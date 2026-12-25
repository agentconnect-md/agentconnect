// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { artifactKindInk } from '@/lib/artifact'
import type {
  ArtifactFolderDto,
  OrgArtifactDto,
  OrgArtifactFolderShareDto,
  OrgArtifactPageDto,
  OrgArtifactShareDto
} from '@/lib/artifact'
import { CONSOLE_SWR_CONFIG } from '@/lib/console-swr'

const api = vi.hoisted(() => ({
  listArtifacts: vi.fn(),
  listOrgArtifactShares: vi.fn(),
  listOrgArtifactFolderShares: vi.fn(),
  revokeArtifactFolderShare: vi.fn(),
  resetArtifactFolderShare: vi.fn(),
  deleteArtifact: vi.fn(),
  updateArtifact: vi.fn(),
  revokeArtifactShare: vi.fn(),
  resetArtifactShare: vi.fn(),
  getArtifact: vi.fn(),
  createArtifactFork: vi.fn(),
  listArtifactFolders: vi.fn(),
  getArtifactFolder: vi.fn(),
  createArtifactFolder: vi.fn(),
  renameArtifactFolder: vi.fn(),
  deleteArtifactFolder: vi.fn(),
  moveArtifact: vi.fn(),
  moveArtifactFolder: vi.fn(),
  createArtifactUpload: vi.fn(),
  completeArtifactUpload: vi.fn()
}))
const nav = vi.hoisted(() => ({ search: '', replace: vi.fn(), push: vi.fn() }))
const pg = vi.hoisted(() => ({ open: vi.fn(), setInput: vi.fn() }))
const env = vi.hoisted(() => ({ role: 'collaborator' as string, mobile: false }))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  ...api
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => '/acme/artifacts',
  useRouter: () => ({ replace: nav.replace, push: nav.push, back: vi.fn() })
}))
vi.mock('@/components/console/PlaygroundProvider', () => ({
  usePlayground: () => ({ openPlayground: pg.open, setPgInput: pg.setInput })
}))
vi.mock('@/lib/org-context', () => ({
  orgColor: () => '#5b6cff',
  useOrgs: () => ({
    activeOrg: { id: 'org-1', name: 'Acme', slug: 'acme' },
    myRole: env.role,
    orgPath: (path: string) => `/acme${path}`
  })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [{ id: AGENT, name: 'atlas', displayName: 'Atlas', runtime: 'claude' }],
    members: []
  })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: { userId: 'user-1' } }) }))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => env.mobile }))
vi.mock('@/components/console/Shell', () => ({ useMobileFilterSlot: () => ({ register: () => undefined }) }))

import { ApiError } from '@/lib/api'
import ArtifactsView from './ArtifactsView'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const AGENT = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const id = (n: number) => `1c7e2e66-6a54-4d9f-8b62-${String(n).padStart(12, '0')}`
const none = {
  rename: false,
  changeAudience: false,
  sharePublic: false,
  revokeShares: false,
  share: false,
  transferOwnership: false,
  setEditorsCanShare: false,
  delete: false,
  moderateLinks: false
}
const all = {
  rename: true,
  changeAudience: true,
  sharePublic: true,
  revokeShares: true,
  share: true,
  transferOwnership: true,
  setEditorsCanShare: true,
  delete: true,
  moderateLinks: true
}

function row(n: number, over: Partial<OrgArtifactDto> = {}): OrgArtifactDto {
  return {
    id: id(n),
    title: `Artifact ${n}`,
    audience: { visibility: 'org', externalProvider: null, editorsAgentId: null },
    owner: { userId: 'user-2', displayName: 'Grace', email: null, platform: null },
    viewerIsOwner: false,
    role: 'viewer',
    sharing: {
      owner: null,
      generalAccess: { tier: 'organization', role: 'viewer', listed: true },
      editorsCanShare: true,
      conversation: null,
      entries: []
    },
    originSessionId: 'session-1',
    originSessionVisible: false,
    latestRevision: 2,
    forkedFrom: null,
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    edit: { action: 'none', reason: null, agentId: null, session: null },
    latest: {
      number: 2,
      entry: 'index.html',
      entryMediaType: 'text/html',
      fileCount: 1,
      totalBytes: 2048,
      producedBy: { agentId: AGENT, name: 'Atlas' },
      producedInSessionId: 'session-1',
      createdAt: '2026-11-20T10:00:00.000Z'
    },
    kind: 'page',
    shared: { any: false, public: false },
    permissions: none,
    ...over
  }
}
const page = (artifacts: OrgArtifactDto[], nextCursor: string | null = null): OrgArtifactPageDto => ({
  artifacts,
  nextCursor
})
function share(n: number, viewerCanView: boolean, over: Partial<OrgArtifactShareDto> = {}): OrgArtifactShareDto {
  const grace = { userId: 'user-2', displayName: 'Grace', email: null, platform: null }
  return {
    id: `share-${n}`,
    artifactId: id(n),
    kind: 'revision',
    revision: 1,
    audience: 'public',
    live: true,
    legacy: false,
    displayTail: '…abc123',
    enabledBy: grace,
    createdBy: grace,
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    revokedAt: null,
    token: null,
    linkPath: null,
    link: null,
    artifact: { id: id(n), title: `Shared ${n}`, owner: null, viewerCanView },
    ...over
  }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

async function settle() {
  for (let i = 0; i < 8; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

async function renderView(search = '', dedupingInterval = 0) {
  nav.search = search
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval }}>
        <ArtifactsView />
      </SWRConfig>
    )
  })
  await settle()
}

const state = () => container.querySelector('[data-artifacts-state]')?.getAttribute('data-artifacts-state')
const rowIds = () =>
  [...container.querySelectorAll('[data-artifact-row]')].map((el) => el.getAttribute('data-artifact-row'))
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}
async function openMenu(rowSelector: string) {
  await click(container.querySelector(`${rowSelector} [data-artifact-actions]`))
  return [...document.body.querySelectorAll('[data-anchored-flyout] [data-action]')]
}
const actionKeys = (items: Element[]) => items.map((el) => el.getAttribute('data-action'))
const currentPlace = () => container.querySelector('[data-artifact-location-bar] [data-crumb="root"]')?.textContent
const placeOptions = () =>
  [...document.querySelectorAll('[role="listbox"] [data-option]')].map((el) => [
    el.getAttribute('data-option'),
    el.textContent,
    el.getAttribute('aria-selected')
  ])

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset()
  api.listArtifactFolders.mockResolvedValue({ folders: [], nextCursor: null })
  api.listOrgArtifactFolderShares.mockResolvedValue({ shares: [], nextCursor: null })
  nav.replace.mockReset()
  nav.push.mockReset()
  pg.open.mockReset().mockImplementation((agent: { id: string }) => `pg_${agent.id}_new`)
  pg.setInput.mockReset()
  env.role = 'collaborator'
  env.mobile = false
  window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'content.example.test' }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  delete window.__AC_ENV
})

describe('uploading files', () => {
  const FOLDER = id(90)
  const folder = (addTo: boolean): ArtifactFolderDto => ({
    id: FOLDER,
    name: 'Team',
    path: [],
    owner: null,
    viewerIsOwner: false,
    role: addTo ? 'editor' : 'viewer',
    sharing: row(1).sharing,
    kind: null,
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: '2026-11-20T10:00:00.000Z',
    permissions: {
      addTo,
      rename: false,
      changeAudience: false,
      share: false,
      move: false,
      transferOwnership: false,
      setEditorsCanShare: false,
      delete: false
    } as ArtifactFolderDto['permissions']
  })
  /** The object store: each PUT waits until the test answers it. */
  class FakeXhr {
    static sent: FakeXhr[] = []
    upload: { onprogress?: (e: { loaded: number }) => void } = {}
    headers: Record<string, string> = {}
    status = 0
    onload?: () => void
    onerror?: () => void
    onabort?: () => void
    method = ''
    url = ''
    open(method: string, url: string) {
      this.method = method
      this.url = url
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value
    }
    send() {
      FakeXhr.sent.push(this)
    }
    abort() {
      this.onabort?.()
    }
    answer(status: number) {
      this.status = status
      this.onload?.()
    }
  }
  const picker = () => container.querySelector<HTMLInputElement>('[data-artifact-upload] input[type="file"]')
  const items = () => [...container.querySelectorAll('[data-artifact-upload-item]')]
  const itemStates = () => items().map((el) => el.getAttribute('data-artifact-upload-item'))
  const choose = async (...files: File[]) => {
    const input = picker()!
    Object.defineProperty(input, 'files', { configurable: true, value: files })
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
  }
  const answer = async (status: number) => {
    await act(async () => FakeXhr.sent.at(-1)!.answer(status))
    await settle()
  }
  const file = (name: string, size = 5) => {
    const made = new File(['hello'], name, { type: 'application/pdf' })
    Object.defineProperty(made, 'size', { value: size })
    return made
  }

  beforeEach(() => {
    FakeXhr.sent = []
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    api.listArtifacts.mockResolvedValue(page([]))
    api.createArtifactUpload.mockResolvedValue({
      state: 'pending',
      artifactId: id(7),
      upload: { url: 'https://store.example.test/x', headers: { 'content-length': '5', 'x-amz-a': 'b' }, expiresAt: '' }
    })
    api.completeArtifactUpload.mockResolvedValue(finished('restricted'))
  })
  afterEach(() => vi.unstubAllGlobals())

  /** `completeArtifactUpload`'s answer as far as the page reads it. */
  const finished = (tier: string) => ({ id: id(7), sharing: { ...row(1).sharing, generalAccess: { tier } } })
  const shared = (tier: string, over: Partial<ArtifactFolderDto> = {}) =>
    ({ ...folder(true), sharing: { ...row(1).sharing, generalAccess: { tier } }, ...over }) as ArtifactFolderDto
  const confirmation = () => document.querySelector('[data-artifact-upload-confirm]')
  const dialogButton = (label: string) =>
    [...document.querySelectorAll('[role="dialog"] button')].find((el) => el.textContent === label)!

  it('asks before a file goes into a public folder, sends nothing on Cancel, and marks the finished file public', async () => {
    api.getArtifactFolder.mockResolvedValue(shared('link'))
    await renderView(`folder=${FOLDER}`)
    await choose(file('plan.pdf'), file('.env'))
    expect(confirmation()?.getAttribute('data-artifact-upload-confirm')).toBe('public')
    expect(confirmation()?.textContent).toContain('“Team” is open to anyone with its link')
    expect(document.querySelector('[data-artifact-upload-secrets]')?.textContent).toBe('.env')
    await click(dialogButton('Cancel'))
    expect([confirmation(), items().length]).toEqual([null, 0])
    expect(api.createArtifactUpload).not.toHaveBeenCalled()

    api.createArtifactUpload.mockResolvedValue({
      ...(await api.createArtifactUpload()),
      generalAccess: { tier: 'link', role: 'viewer', listed: false, inherited: true }
    })
    api.createArtifactUpload.mockClear()
    api.completeArtifactUpload.mockResolvedValue(finished('link'))
    await choose(file('plan.pdf'))
    await click(dialogButton('Upload anyway'))
    await answer(200)
    expect(itemStates()).toEqual(['done'])
    expect(items()[0]!.querySelector('[data-artifact-upload-public]')?.textContent).toContain('Anyone with the link')
  })

  it('stops before sending the bytes when the folder became public after the page read it, until the person goes on', async () => {
    api.getArtifactFolder.mockResolvedValue(shared('organization'))
    api.createArtifactUpload.mockResolvedValue({
      state: 'pending',
      artifactId: id(7),
      generalAccess: { tier: 'link', role: 'viewer', listed: false, inherited: true },
      upload: { url: 'https://store.example.test/x', headers: {}, expiresAt: '' }
    })
    await renderView(`folder=${FOLDER}`)
    await choose(file('plan.pdf'))
    expect([confirmation(), itemStates(), FakeXhr.sent.length]).toEqual([null, ['failed'], 0])
    expect(items()[0]!.querySelector('[role="alert"]')?.textContent).toContain('now open to anyone with its link')
    await click([...items()[0]!.querySelectorAll('button')].find((el) => el.textContent === 'Upload anyway')!)
    expect(FakeXhr.sent.length).toBe(1)
    const keys = api.createArtifactUpload.mock.calls.map((call) => call[1].idempotencyKey)
    expect(keys[0]).toBe(keys[1])
  })

  it('asks about names that look like secrets where others can open them, and not at the person’s own top level', async () => {
    api.getArtifactFolder.mockResolvedValue(shared('organization'))
    await renderView(`folder=${FOLDER}`)
    await choose(file('id_rsa'))
    expect(confirmation()?.getAttribute('data-artifact-upload-confirm')).toBe('shared')
    expect(api.createArtifactUpload).not.toHaveBeenCalled()
    await click(dialogButton('Cancel'))
    await renderView()
    await choose(file('id_rsa'))
    expect(confirmation()).toBeNull()
    expect(api.createArtifactUpload).toHaveBeenCalledTimes(1)
  })

  it('sends any file to the top level with its progress, then lists it and links to it', async () => {
    await renderView()
    expect(picker()!.accept).toBe('')
    await choose(file('Q3 plan.pdf'))
    expect(api.createArtifactUpload).toHaveBeenCalledWith('org-1', {
      fileName: 'Q3 plan.pdf',
      mediaType: 'application/pdf',
      bytes: 5,
      sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      folderId: null,
      idempotencyKey: expect.any(String)
    })
    const put = FakeXhr.sent[0]!
    expect([put.method, put.url, put.headers]).toEqual(['PUT', 'https://store.example.test/x', { 'x-amz-a': 'b' }])
    await act(async () => put.upload.onprogress?.({ loaded: 2 }))
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('40')
    expect(api.completeArtifactUpload).not.toHaveBeenCalled()

    api.listArtifacts.mockResolvedValue(
      page([row(7, { latest: { ...row(7).latest, producedBy: { agentId: null, name: 'Grace' } } })])
    )
    await answer(200)
    expect(api.completeArtifactUpload).toHaveBeenCalledWith('org-1', id(7))
    expect(itemStates()).toEqual(['done'])
    expect(items()[0]!.querySelector('a')?.getAttribute('href')).toBe(`/acme/artifacts/${id(7)}`)
    expect(rowIds()).toEqual([id(7)])
    // No agent made it, so the Agent column stays empty rather than naming the person as an agent.
    expect(container.querySelector('[data-artifact-row]')?.textContent).toContain('—')
  })

  it('sends a file into the open folder', async () => {
    api.getArtifactFolder.mockResolvedValue(folder(true))
    await renderView(`folder=${FOLDER}`)
    await choose(file('notes.bin'))
    expect(api.createArtifactUpload.mock.calls[0]![1]).toMatchObject({ folderId: FOLDER })
    expect(items()[0]!.textContent).toContain('In Team')
  })

  it('offers no upload in a folder the person can only view, nor in Shared with me', async () => {
    api.getArtifactFolder.mockResolvedValue(folder(false))
    await renderView(`folder=${FOLDER}&place=shared`)
    expect(picker()).toBeNull()
    await renderView('place=shared')
    expect(picker()).toBeNull()
  })

  it('offers an organization Viewer neither New folder nor Upload, at their own top level or in a folder', async () => {
    env.role = 'viewer'
    await renderView()
    expect(picker()).toBeNull()
    expect(container.textContent).not.toContain('New folder')
    api.getArtifactFolder.mockResolvedValue(folder(true))
    await renderView(`folder=${FOLDER}`)
    expect(picker()).toBeNull()
  })

  it('refuses a file over the limit or an empty one before sending anything', async () => {
    window.__AC_ENV = { ...window.__AC_ENV, FILE_TRANSFER_MAX_BYTES: String(1024 * 1024 * 1024) }
    await renderView()
    await choose(file('movie.mov', 200 * 1024 * 1024 + 1), file('empty.txt', 0))
    expect(itemStates()).toEqual(['failed', 'failed'])
    expect(items()[0]!.querySelector('[role="alert"]')?.textContent).toContain('at most 200.0 MB')
    expect(items()[1]!.querySelector('[role="alert"]')?.textContent).toContain('empty')
    // Trying the same file again cannot help, so only dismissing is offered.
    expect(items()[0]!.querySelectorAll('button')).toHaveLength(1)
    expect(api.createArtifactUpload).not.toHaveBeenCalled()
  })

  it('retries a failed upload with the same key, and still sends the next file', async () => {
    await renderView()
    await choose(file('a.pdf'), file('b.pdf'))
    expect(itemStates()).toEqual(['sending', 'waiting'])
    await answer(500)
    expect(itemStates()).toEqual(['failed', 'sending'])
    expect(api.completeArtifactUpload).not.toHaveBeenCalled()
    await answer(200)
    await click(items()[0]!.querySelector('.dsbtn'))
    const keys = api.createArtifactUpload.mock.calls.map((c) => [c[1].fileName, c[1].idempotencyKey])
    expect(keys.map((k) => k[0])).toEqual(['a.pdf', 'b.pdf', 'a.pdf'])
    expect(keys[2]![1]).toBe(keys[0]![1])
    expect(keys[1]![1]).not.toBe(keys[0]![1])
    await answer(200)
    expect(itemStates()).toEqual(['done', 'done'])
  })

  it('cancels the one being sent and goes on to the next', async () => {
    await renderView()
    await choose(file('a.pdf'), file('b.pdf'))
    await click(items()[0]!.querySelector('button[aria-label="Cancel uploading a.pdf"]'))
    expect(items().map((el) => el.textContent)).toEqual([expect.stringContaining('b.pdf')])
    expect(itemStates()).toEqual(['sending'])
    expect(FakeXhr.sent).toHaveLength(2)
    expect(api.completeArtifactUpload).not.toHaveBeenCalled()
  })

  it('says why the server refused', async () => {
    await renderView()
    api.createArtifactUpload.mockRejectedValue(new ApiError('full', 409, 'ARTIFACT_ORG_LIMIT'))
    await choose(file('a.pdf'))
    expect(items()[0]!.textContent).toContain('enough artifact storage')
  })
})

describe('ArtifactsView states', () => {
  it('says artifacts are not enabled without a content domain, and reads nothing', async () => {
    window.__AC_ENV = {}
    await renderView()
    expect(container.querySelector('[data-testid="artifacts-not-enabled"]')).toBeTruthy()
    expect(api.listArtifacts).not.toHaveBeenCalled()
  })

  it('says artifacts are not enabled when the CP refuses with ARTIFACTS_NOT_ENABLED', async () => {
    api.listArtifacts.mockRejectedValue(new ApiError('off', 409, 'ARTIFACTS_NOT_ENABLED'))
    await renderView()
    expect(container.querySelector('[data-testid="artifacts-not-enabled"]')).toBeTruthy()
  })

  it('shows each place’s empty state, and the filtered empty state with a way back that keeps the place', async () => {
    api.listArtifacts.mockResolvedValue(page([]))
    await renderView()
    expect(state()).toBe('empty')
    expect(container.textContent).toContain('No artifacts yet')
    await renderView('place=mine')
    expect(container.textContent).toContain('No artifacts of yours yet')
    await renderView('place=shared')
    expect(container.textContent).toContain('Nothing shared with you yet')

    await renderView('place=shared&type=page')
    expect(state()).toBe('no-matches')
    await click(container.querySelector('[data-artifacts-state="no-matches"] button'))
    expect(nav.replace).toHaveBeenCalledWith('/acme/artifacts?place=shared', { scroll: false })
  })

  it('shows a failure with a retry', async () => {
    api.listArtifacts.mockRejectedValueOnce(new ApiError('boom', 500))
    await renderView()
    expect(state()).toBe('failed')
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await click(container.querySelector('[data-artifacts-state="failed"] button'))
    expect(rowIds()).toEqual([id(1)])
  })
})

describe('ArtifactsView places (artifacts.md §11.5)', () => {
  it('picks All artifacts, My artifacts or Shared with me from the first breadcrumb’s menu, with no rail', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView('place=shared')
    expect(container.querySelector('[data-artifact-places]')).toBeNull()
    expect(currentPlace()).toBe('Shared with me')
    expect(container.querySelector('[data-artifacts-filters] [data-filter="place"]')).toBeNull()
    // At the top level the place is the current crumb, and it and the caret both open the place menu.
    const label = container.querySelector('[data-crumb="root"]')!
    expect(label.tagName).toBe('BUTTON')
    expect(label.getAttribute('aria-current')).toBe('page')
    const caret = container.querySelector('[data-filter="place"]')!
    expect(caret.getAttribute('aria-label')).toBe('Switch location')
    expect(caret.getAttribute('title')).toBe('Switch location')
    await click(label)
    expect(placeOptions()).toHaveLength(3)
    await click(document.querySelector('[data-anchored-flyout-backdrop]'))
    await click(caret)
    expect(placeOptions()).toEqual([
      ['all', 'All artifacts', 'false'],
      ['mine', 'My artifacts', 'false'],
      ['shared', 'Shared with me', 'true']
    ])
    // Three places need no search box.
    expect(document.querySelector('[data-anchored-flyout] input')).toBeNull()
    expect(container.querySelector('[data-scope]')).toBeNull()
    await click(document.querySelector('[data-option="mine"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts?place=mine', { scroll: false })
    await click(caret)
    await click(document.querySelector('[data-option="all"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts', { scroll: false })
  })

  it('adds Public links for an organization owner', async () => {
    env.role = 'owner'
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView('place=shared')
    await click(container.querySelector('[data-filter="place"]'))
    expect(placeOptions().map(([place]) => place)).toEqual(['all', 'mine', 'shared', 'public'])
    await click(document.querySelector('[data-option="public"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts?tab=public&place=shared', { scroll: false })
  })
})

describe('ArtifactsView list', () => {
  it('draws every column, naming the organization for an ownerless artifact', async () => {
    api.listArtifacts.mockResolvedValue(
      page([
        row(1, { shared: { any: true, public: true }, latest: { ...row(1).latest, fileCount: 3, totalBytes: 4096 } }),
        row(2, { owner: null, kind: 'pdf' })
      ])
    )
    await renderView()
    // The kind is the title's colored tile, not a column of its own.
    expect([...container.querySelectorAll('.row.h span')].map((el) => el.textContent)).toEqual([
      'Title',
      'Agent',
      'Owner',
      'Updated',
      'Size',
      ''
    ])
    const [first, second] = [...container.querySelectorAll('[data-artifact-row]')]
    const tile = (el: Element) => el.querySelector('[data-kind-tile]')!
    expect(tile(first!).getAttribute('role')).toBe('img')
    expect(tile(first!).getAttribute('aria-label')).toBe('Page')
    expect(tile(first!).getAttribute('title')).toBe('Page')
    expect(tile(first!).querySelector('svg')?.getAttribute('stroke')).toBe(artifactKindInk('#0e8f9c'))
    expect(tile(second!).getAttribute('aria-label')).toBe('PDF')
    expect(first!.textContent).toContain('Artifact 1')
    expect(first!.textContent).toContain('Page')
    expect(first!.textContent).toContain('Atlas')
    expect(first!.textContent).toContain('Grace')
    expect(first!.textContent).toContain('4.0 KB')
    expect(first!.textContent).toContain('3 files')
    // The row leaves out the revision number, the audience and whether it is shared.
    expect(first!.textContent).not.toContain('r2 ·')
    expect(first!.textContent).not.toContain('Public link')
    expect(second!.textContent).toContain('PDF')
    expect(second!.textContent).toContain('Acme')
    expect(second!.textContent).not.toContain('Not shared')
    expect(first!.querySelector('a')?.getAttribute('href')).toBe(`/acme/artifacts/${id(1)}`)
    // Agent and owner cells carry a mark before the name, as Sessions and the Share dialog do.
    expect(first!.querySelector('[data-agent-cell]')?.textContent).toBe('Atlas')
    // An ownerless artifact is the organization's: its mark (here its initial) and its name.
    expect([...second!.querySelectorAll('[data-person-cell]')].map((el) => el.textContent)).toEqual(['AAcme'])
  })

  it('opens a row from anywhere but its own controls, as the console’s other lists do', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView()
    const first = container.querySelector<HTMLElement>('[data-artifact-row]')!
    expect(first.classList.contains('click')).toBe(true)
    await act(async () => first.querySelector<HTMLElement>('[data-agent-cell]')!.click())
    expect(nav.push).toHaveBeenCalledExactlyOnceWith(`/acme/artifacts/${id(1)}`)
    nav.push.mockReset()
    await act(async () => first.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click())
    expect(nav.push).not.toHaveBeenCalled()
  })

  it('names an agent no longer in the roster by its recorded name', async () => {
    const gone = { agentId: '5d2f4e11-0c9a-4b7e-8f31-6a1d2c3b4e5f', name: 'retired-bot' }
    api.listArtifacts.mockResolvedValue(page([row(1, { latest: { ...row(1).latest, producedBy: gone } })]))
    await renderView()
    expect(container.querySelector('[data-artifact-row] [data-agent-cell]')?.textContent).toBe('retired-bot')
  })

  it('passes the URL’s place and filters to the list route, and opens on All artifacts', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView(`place=shared&agent=${AGENT}&type=page`)
    expect(api.listArtifacts).toHaveBeenCalledWith(
      { place: 'shared', agentId: AGENT, type: 'page' },
      { orgId: 'org-1', limit: 25 }
    )
    api.listArtifacts.mockClear()
    await renderView()
    expect(currentPlace()).toBe('All artifacts')
    expect(api.listArtifacts).toHaveBeenCalledExactlyOnceWith({ place: 'all' }, { orgId: 'org-1', limit: 25 })
  })

  it('writes a place or filter change to the URL, keeping the other', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView('type=page')
    await click(container.querySelector('[data-filter="place"]'))
    await click(document.querySelector('[data-option="shared"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts?place=shared&type=page', { scroll: false })
    await click(container.querySelector('[data-filter="agent"]'))
    await click(document.querySelector(`[data-option="${AGENT}"]`))
    expect(nav.replace).toHaveBeenLastCalledWith(`/acme/artifacts?agent=${AGENT}&type=page`, { scroll: false })
  })

  it('colors each type in the type filter as its tile, leaving All types neutral', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView()
    await click(container.querySelector('[data-filter="type"]'))
    const stroke = (v: string) => document.querySelector(`[data-option="${v}"] svg`)?.getAttribute('stroke')
    expect(stroke('pdf')).toBe(artifactKindInk('#dc4b4b'))
    expect(stroke('slides')).toBe(artifactKindInk('#e0700f'))
    expect(stroke('all')).toBe('var(--text-tertiary)')
  })

  it('narrows the agent menu as the person types', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView()
    await click(container.querySelector('[data-filter="agent"]'))
    const menu = document.querySelector('[data-anchored-flyout]')!
    const shown = () => [...menu.querySelectorAll('[data-option]')].map((el) => el.getAttribute('data-option'))
    const search = async (value: string) => {
      const input = menu.querySelector('input')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    expect(shown()).toEqual(['all', AGENT])
    await search('atl')
    expect(shown()).toEqual([AGENT])
    await search('zzz')
    expect(shown()).toEqual([])
    expect(menu.textContent).toContain('No matches')
  })

  it('follows short filtered pages until it has rows, then loads more on request', async () => {
    api.listArtifacts
      .mockResolvedValueOnce(page([], 'c1'))
      .mockResolvedValueOnce(page([row(1)], 'c2'))
      .mockResolvedValueOnce(
        page(
          Array.from({ length: 30 }, (_, i) => row(i + 10)),
          'c3'
        )
      )
      .mockResolvedValueOnce(page([row(99)]))
    await renderView('type=page')
    // The empty first page and the one-row second are followed into a third, which fills the screen.
    expect(api.listArtifacts.mock.calls.map(([, opts]) => opts.cursor)).toEqual([undefined, 'c1', 'c2'])
    expect(rowIds()).toHaveLength(31)
    await click(container.querySelector('[data-artifacts-more]'))
    expect(api.listArtifacts.mock.calls.at(-1)![1]).toMatchObject({ cursor: 'c3' })
    expect(rowIds()).toHaveLength(32)
    expect(container.querySelector('[data-artifacts-more]')).toBeNull()
  })
})

describe('ArtifactsView row actions', () => {
  it('gives a member who can view only open and share', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView()
    expect(actionKeys(await openMenu('[data-artifact-row]'))).toEqual(['open', 'share'])
  })

  it('gives the owner rename and delete, and no revisions or session items', async () => {
    api.listArtifacts.mockResolvedValue(
      page([row(1, { viewerIsOwner: true, permissions: all, originSessionVisible: true })])
    )
    await renderView()
    expect(actionKeys(await openMenu('[data-artifact-row]'))).toEqual(['open', 'share', 'rename', 'delete'])
  })

  it('renames and re-reads the list', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1, { permissions: all })]))
    api.updateArtifact.mockResolvedValue({})
    await renderView()
    const rename = (await openMenu('[data-artifact-row]')).find((el) => el.getAttribute('data-action') === 'rename')
    await click(rename)
    const input = document.body.querySelector<HTMLInputElement>('[data-artifact-dialog="rename"] input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'Launch plan')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const calls = api.listArtifacts.mock.calls.length
    await click(
      [...document.body.querySelectorAll('[data-artifact-dialog="rename"] .modalfoot button')].find(
        (el) => el.textContent === 'Save'
      )
    )
    expect(api.updateArtifact).toHaveBeenCalledWith(id(1), { title: 'Launch plan' })
    expect(api.listArtifacts.mock.calls.length).toBeGreaterThan(calls)
  })

  it('confirms a delete as final before deleting', async () => {
    api.listArtifacts.mockResolvedValueOnce(page([row(1, { permissions: all }), row(2)]))
    api.deleteArtifact.mockResolvedValue(undefined)
    await renderView()
    await click(
      (await openMenu(`[data-artifact-row="${id(1)}"]`)).find((el) => el.getAttribute('data-action') === 'delete')
    )
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('all of its revisions, and all of its share links')
    expect(dialog.textContent).toContain('can’t be undone')
    expect(api.deleteArtifact).not.toHaveBeenCalled()
    api.listArtifacts.mockResolvedValue(page([row(2)]))
    await click([...dialog.querySelectorAll('button')].find((el) => el.textContent === 'Delete'))
    expect(api.deleteArtifact).toHaveBeenCalledWith(id(1))
    expect(rowIds()).toEqual([id(2)])
  })

  it('opens the actions in a bottom sheet on a phone', async () => {
    env.mobile = true
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView()
    // The trigger names what it opens: a dialog here, a menu on desktop.
    expect(container.querySelector('[data-artifact-actions]')?.getAttribute('aria-haspopup')).toBe('dialog')
    await click(container.querySelector('[data-artifact-actions]'))
    const sheet = container.querySelector('[data-artifact-actions-sheet]')
    expect(sheet).toBeTruthy()
    expect(actionKeys([...sheet!.querySelectorAll('[data-action]')])).toEqual(['open', 'share'])
  })
})

describe('ArtifactsView Open session (artifacts.md §11.7)', () => {
  const editable = { action: 'edit' as const, reason: null, agentId: AGENT, session: null }

  it('puts Open session after Open and, with nothing to return to, opens a new session with the composer filled in', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1, { edit: editable })]))
    await renderView()
    const items = await openMenu('[data-artifact-row]')
    expect(actionKeys(items)).toEqual(['open', 'edit', 'share'])
    const item = items.find((el) => el.getAttribute('data-action') === 'edit')
    expect(item?.textContent).toBe('Open session')
    expect(item?.querySelector('svg.lucide-messages-square')).not.toBeNull()
    await click(item)
    expect(pg.setInput).toHaveBeenCalledWith(`pg_${AGENT}_new`, `Update artifact \`${id(1)}\` (latest revision r2): `)
    expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_${AGENT}_new?artifact=${id(1)}`)
  })

  it('returns to the person’s own conversation with the artifact beside it, leaving its composer alone', async () => {
    const session = { id: 'pg_mine', conversationId: 'conv-1' }
    api.listArtifacts.mockResolvedValue(page([row(1, { edit: { ...editable, session } })]))
    await renderView()
    await click((await openMenu('[data-artifact-row]')).find((el) => el.getAttribute('data-action') === 'edit'))
    expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_mine?artifact=${id(1)}`)
    expect(pg.open).not.toHaveBeenCalled()
    expect(pg.setInput).not.toHaveBeenCalled()
  })

  it('returns to the person’s own conversation even when the producing agent was deleted', async () => {
    const session = { id: 'pg_mine', conversationId: 'conv-1' }
    api.listArtifacts.mockResolvedValue(
      page([row(1, { edit: { action: 'edit', reason: 'agent-deleted', agentId: null, session } })])
    )
    await renderView()
    await click((await openMenu('[data-artifact-row]')).find((el) => el.getAttribute('data-action') === 'edit'))
    expect(document.body.querySelector('[data-artifact-dialog="edit-agent"]')).toBeNull()
    expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_mine?artifact=${id(1)}`)
  })

  it('keeps Open session for an editor whose producing agent was deleted, and opens a new one with the agent they pick', async () => {
    api.listArtifacts.mockResolvedValue(
      page([row(1, { edit: { action: 'edit', reason: 'agent-deleted', agentId: null, session: null } })])
    )
    await renderView()
    const items = await openMenu('[data-artifact-row]')
    expect(actionKeys(items)).toEqual(['open', 'edit', 'share'])
    await click(items.find((el) => el.getAttribute('data-action') === 'edit'))
    const dialog = document.body.querySelector('[data-artifact-dialog="edit-agent"]')!
    expect(dialog.textContent).toContain('The agent that created this artifact was deleted')
    const confirm = [...dialog.querySelectorAll('.modalfoot button')].find((el) => el.textContent === 'New session')!
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    await click(dialog.querySelector(`[data-pick-agent="${AGENT}"]`))
    await click(confirm)
    expect(api.createArtifactFork).not.toHaveBeenCalled()
    expect(pg.setInput).toHaveBeenCalledWith(`pg_${AGENT}_new`, `Update artifact \`${id(1)}\` (latest revision r2): `)
    expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_${AGENT}_new?artifact=${id(1)}`)
  })

  it('picks an agent for a new session when the default one is not in the person’s roster', async () => {
    const elsewhere = {
      action: 'edit' as const,
      reason: null,
      agentId: '9f9f9f9f-0000-4000-8000-000000000000',
      session: null
    }
    api.listArtifacts.mockResolvedValue(page([row(1, { edit: elsewhere })]))
    await renderView()
    await click((await openMenu('[data-artifact-row]')).find((el) => el.getAttribute('data-action') === 'edit'))
    expect(document.body.querySelector('[data-artifact-dialog="edit-agent"]')!.textContent).toContain(
      'You can’t use the agent that created this artifact'
    )
    expect(pg.open).not.toHaveBeenCalled()
  })

  it('gives a viewer Fork, with a picked agent when the producing agent was deleted, then opens the fork beside a new chat', async () => {
    api.listArtifacts.mockResolvedValue(
      page([row(1, { edit: { action: 'fork', reason: 'agent-deleted', agentId: null, session: null } })])
    )
    api.createArtifactFork.mockResolvedValue({
      ...row(7),
      latestRevision: 1,
      linkPath: '/acme/artifacts/x',
      agentId: AGENT
    })
    await renderView()
    const items = await openMenu('[data-artifact-row]')
    const fork = items.find((el) => el.getAttribute('data-action') === 'fork')
    expect(fork?.textContent).toBe('Fork')
    await click(fork)
    const dialog = document.body.querySelector('[data-artifact-dialog="fork"]')!
    expect(dialog.textContent).toContain('You can’t edit this artifact')
    const confirm = [...dialog.querySelectorAll('.modalfoot button')].find((el) => el.textContent === 'Fork')!
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    await click(dialog.querySelector(`[data-pick-agent="${AGENT}"]`))
    await click(confirm)
    await settle()
    expect(api.createArtifactFork).toHaveBeenCalledWith(id(1), {
      revision: 2,
      agentId: AGENT,
      idempotencyKey: expect.any(String)
    })
    expect(pg.setInput).toHaveBeenCalledWith(`pg_${AGENT}_new`, `Update artifact \`${id(7)}\` (latest revision r1): `)
    expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_${AGENT}_new?artifact=${id(7)}`)
  })

  it('offers Open session in the phone’s bottom sheet and opens it without the dock', async () => {
    env.mobile = true
    api.listArtifacts.mockResolvedValue(page([row(1, { edit: editable })]))
    await renderView()
    await click(container.querySelector('[data-artifact-actions]'))
    const sheet = container.querySelector('[data-artifact-actions-sheet]')!
    expect(actionKeys([...sheet.querySelectorAll('[data-action]')])).toEqual(['open', 'edit', 'share'])
    await click(sheet.querySelector('[data-action="edit"]'))
    expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_${AGENT}_new`)
  })
})

describe('ArtifactsView forks', () => {
  it('names a fork’s source on its row without nesting a link in the row', async () => {
    api.listArtifacts.mockResolvedValue(
      page([row(1, { forkedFrom: { artifactId: id(9), revision: 2, title: 'Source plan' } }), row(2)])
    )
    await renderView()
    const fork = container.querySelector(`[data-artifact-row="${id(1)}"] [data-artifact-fork-of]`)!
    expect(fork.textContent).toBe('Fork of Source plan')
    expect(fork.querySelector('a')).toBeNull()
    expect(container.querySelector(`[data-artifact-row="${id(2)}"] [data-artifact-fork-of]`)).toBeNull()
  })
})

describe('ArtifactsView public links', () => {
  it('hides the public-links tab from anyone but an organization owner', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView('tab=public')
    await click(container.querySelector('[data-filter="place"]'))
    expect(placeOptions().map(([place]) => place)).toEqual(['all', 'mine', 'shared'])
    expect(api.listOrgArtifactShares).not.toHaveBeenCalled()
    expect(rowIds()).toEqual([id(1)])
  })

  it('lists public links for an organization owner, with revoke and delete even where they cannot open', async () => {
    env.role = 'owner'
    api.listOrgArtifactShares.mockResolvedValue({ shares: [share(1, false), share(2, true)], nextCursor: null })
    api.revokeArtifactShare.mockResolvedValue(undefined)
    await renderView('tab=public')
    // Public links lists links, so the place menu stays and the filter row is not drawn.
    expect(currentPlace()).toBe('Public links')
    expect(container.querySelector('[data-artifacts-filters]')).toBeNull()
    const [hidden, visible] = [...container.querySelectorAll('[data-public-share]')]
    expect(hidden!.textContent).toContain('Shared 1')
    expect(hidden!.textContent).toContain('Acme')
    expect(hidden!.textContent).toContain('Grace')
    expect(hidden!.querySelector('a')).toBeNull()
    expect(visible!.querySelector('a')?.getAttribute('href')).toBe(`/acme/artifacts/${id(2)}?revision=1`)

    const items = await openMenu('[data-public-share="share-1"]')
    expect(actionKeys(items)).toEqual(['revoke', 'reset', 'delete'])
    await click(items[0])
    api.listOrgArtifactShares.mockResolvedValue({ shares: [share(2, true)], nextCursor: null })
    await click(
      [...document.body.querySelectorAll('[role="dialog"] button')].find((el) => el.textContent === 'Revoke link')
    )
    expect(api.revokeArtifactShare).toHaveBeenCalledWith(id(1), 'share-1')
    expect(container.querySelectorAll('[data-public-share]')).toHaveLength(1)
  })

  it('names each link’s kind, opens a latest link at the newest revision, and resets one after confirming', async () => {
    env.role = 'owner'
    api.listOrgArtifactShares.mockResolvedValue({
      shares: [share(1, true, { kind: 'latest', revision: null }), share(2, true, { legacy: true })],
      nextCursor: null
    })
    api.resetArtifactShare.mockResolvedValue(share(1, true, { kind: 'latest', revision: null }))
    await renderView('tab=public')
    const [latest, legacy] = [...container.querySelectorAll<HTMLElement>('[data-public-share]')]
    expect(latest!.querySelector('[data-public-share-kind="latest"]')!.textContent).toBe('Latest')
    expect(latest!.querySelector('a')?.getAttribute('href')).toBe(`/acme/artifacts/${id(1)}`)
    expect(legacy!.querySelector('[data-public-share-kind="revision"]')!.textContent).toBe('r1')
    // Never an address, only the token's tail.
    expect(container.querySelector('[data-public-shares]')!.textContent).not.toContain('/share/')

    const items = await openMenu('[data-public-share="share-1"]')
    expect(actionKeys(items)).toEqual(['open', 'revoke', 'reset', 'delete'])
    await click(items[2])
    const dialog = document.body.querySelector('[data-artifact-dialog="reset"]')!
    expect(dialog.textContent).toContain('The old address will stop working immediately')
    await click(
      [...document.body.querySelectorAll('[role="dialog"] button')].find((el) => el.textContent === 'Reset link')
    )
    expect(api.resetArtifactShare).toHaveBeenCalledWith(id(1), 'share-1')
  })

  it('lists public folders beside the links, turning one off or resetting it without opening it', async () => {
    env.role = 'owner'
    const grace = { userId: 'user-2', displayName: 'Grace', email: null, platform: null }
    const folderShare = (n: number, viewerCanView: boolean): OrgArtifactFolderShareDto => ({
      id: `folder-share-${n}`,
      folderId: id(n),
      audience: 'public',
      live: true,
      displayTail: '…fol123',
      enabledBy: grace,
      createdBy: grace,
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T10:00:00.000Z',
      revokedAt: null,
      token: null,
      linkPath: null,
      link: null,
      folder: { id: id(n), name: `Folder ${n}`, owner: null, viewerCanView }
    })
    api.listOrgArtifactShares.mockResolvedValue({ shares: [], nextCursor: null })
    api.listOrgArtifactFolderShares.mockResolvedValue({
      shares: [folderShare(1, false), folderShare(2, true)],
      nextCursor: null
    })
    api.revokeArtifactFolderShare.mockResolvedValue(undefined)
    api.resetArtifactFolderShare.mockResolvedValue(folderShare(1, false))
    await renderView('tab=public')
    const [hidden, visible] = [...container.querySelectorAll('[data-public-folder]')]
    expect(hidden!.textContent).toContain('Folder 1')
    expect(hidden!.querySelector('a')).toBeNull()
    expect(visible!.querySelector('a')?.getAttribute('href')).toBe(`/acme/artifacts?folder=${id(2)}`)
    expect(container.querySelector('[data-public-folders]')!.textContent).not.toContain('/share/')

    const items = await openMenu(`[data-public-folder="${id(1)}"]`)
    expect(actionKeys(items)).toEqual(['revoke', 'reset'])
    await click(items[1])
    expect(document.body.querySelector('[data-artifact-dialog="reset-folder"]')!.textContent).toContain('Folder 1')
    await click(
      [...document.body.querySelectorAll('[role="dialog"] button')].find((el) => el.textContent === 'Reset link')
    )
    expect(api.resetArtifactFolderShare).toHaveBeenCalledWith(id(1), 'folder-share-1')

    const again = await openMenu(`[data-public-folder="${id(1)}"]`)
    await click(again[0])
    api.listOrgArtifactFolderShares.mockResolvedValue({ shares: [folderShare(2, true)], nextCursor: null })
    await click(
      [...document.body.querySelectorAll('[role="dialog"] button')].find((el) => el.textContent === 'Revoke link')
    )
    expect(api.revokeArtifactFolderShare).toHaveBeenCalledWith(id(1), 'folder-share-1')
    expect(container.querySelectorAll('[data-public-folder]')).toHaveLength(1)
  })

  it('shows the empty public-links state', async () => {
    env.role = 'owner'
    api.listOrgArtifactShares.mockResolvedValue({ shares: [], nextCursor: null })
    await renderView('tab=public')
    expect(state()).toBe('empty')
  })
})

describe('ArtifactsView folders (artifacts.md §15)', () => {
  const F = (n: number) => `2d9e4f10-7a3b-4c5d-8e6f-${String(n).padStart(12, '0')}`
  const noFolderRights = {
    addTo: false,
    rename: false,
    share: false,
    move: false,
    transferOwnership: false,
    setEditorsCanShare: false,
    delete: false
  }
  const ownFolderRights = {
    addTo: true,
    rename: true,
    share: true,
    move: true,
    transferOwnership: true,
    setEditorsCanShare: true,
    delete: true
  }
  function folder(n: number, over: Partial<ArtifactFolderDto> = {}): ArtifactFolderDto {
    return {
      id: F(n),
      name: `Folder ${n}`,
      path: [],
      owner: { userId: 'user-1', displayName: 'Ada', email: null, platform: null },
      viewerIsOwner: true,
      role: 'owner',
      sharing: {
        owner: { userId: 'user-1', displayName: 'Ada', email: null, platform: null },
        generalAccess: { tier: 'restricted', role: 'viewer', listed: false },
        editorsCanShare: true,
        conversation: null,
        entries: []
      },
      kind: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
      permissions: ownFolderRights,
      ...over
    }
  }
  const folderRows = () =>
    [...container.querySelectorAll('[data-artifact-folder-row]')].map((el) =>
      el.getAttribute('data-artifact-folder-row')
    )
  const crumbs = () =>
    [...container.querySelectorAll('[data-artifact-breadcrumbs] [data-crumb]')].map((el) => el.textContent)
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const button = (root: ParentNode, text: string) =>
    [...root.querySelectorAll('button')].find((el) => el.textContent?.trim() === text)

  it('shows My artifacts as my top-level folders, then my top-level artifacts, each folder opening by its address', async () => {
    api.listArtifactFolders.mockResolvedValue({ folders: [folder(1)], nextCursor: null })
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView('place=mine')
    expect(api.listArtifactFolders).toHaveBeenCalledWith(
      { parentId: 'root', place: 'mine' },
      { orgId: 'org-1', limit: 100 }
    )
    expect(api.listArtifacts).toHaveBeenCalledWith({ place: 'mine', folderId: 'root' }, { orgId: 'org-1', limit: 25 })
    expect(folderRows()).toEqual([F(1)])
    expect(rowIds()).toEqual([id(1)])
    const tile = container.querySelector(`[data-artifact-folder-row="${F(1)}"] [data-kind-tile]`) as HTMLElement
    expect(tile.getAttribute('aria-label')).toBe('Folder')
    expect(tile.querySelector('svg')?.getAttribute('stroke')).toBe(artifactKindInk('#d99a0b'))
    expect(container.querySelector(`[data-artifact-folder-row="${F(1)}"] a`)?.getAttribute('href')).toBe(
      `/acme/artifacts?place=mine&folder=${F(1)}`
    )
    // The top level has the same location bar as a folder: the place as its only crumb, then New folder.
    expect(crumbs()).toEqual(['My artifacts'])
    expect(container.querySelector('[data-artifact-location-bar] [data-filter="place"]')).toBeTruthy()
    expect(container.querySelector('[data-artifact-location-bar] [data-artifact-new-folder]')).toBeTruthy()
    expect(container.querySelector('[data-artifacts-filters] [data-artifact-new-folder]')).toBeNull()
  })

  it('shows All artifacts as folders and artifacts of mine and shared with me, where I can create and folders stay under it', async () => {
    api.listArtifactFolders.mockResolvedValue({
      folders: [folder(1), folder(2, { viewerIsOwner: false })],
      nextCursor: null
    })
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView()
    expect(api.listArtifactFolders).toHaveBeenCalledWith({ place: 'all' }, { orgId: 'org-1', limit: 100 })
    expect(folderRows()).toEqual([F(1), F(2)])
    expect(crumbs()).toEqual(['All artifacts'])
    expect(container.querySelector('[data-artifact-location-bar] [data-artifact-new-folder]')).toBeTruthy()
    expect(container.querySelector(`[data-artifact-folder-row="${F(2)}"] a`)?.getAttribute('href')).toBe(
      `/acme/artifacts?place=all&folder=${F(2)}`
    )
    api.getArtifactFolder.mockResolvedValue(folder(2, { viewerIsOwner: false }))
    await renderView(`place=all&folder=${F(2)}`)
    expect(crumbs()).toEqual(['All artifacts', 'Folder 2'])
    expect(container.querySelector('[data-crumb="root"]')?.getAttribute('href')).toBe('/acme/artifacts')
  })

  it('opens a folder with breadcrumbs, lists everything in it, and keeps the filters working inside it', async () => {
    api.getArtifactFolder.mockResolvedValue(folder(2, { path: [{ id: F(1), name: 'Folder 1' }] }))
    api.listArtifactFolders.mockResolvedValue({ folders: [folder(3)], nextCursor: null })
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView(`place=mine&folder=${F(2)}`)
    expect(api.listArtifacts).toHaveBeenCalledWith({ folderId: F(2) }, { orgId: 'org-1', limit: 25 })
    expect(api.listArtifactFolders).toHaveBeenCalledWith({ parentId: F(2) }, { orgId: 'org-1', limit: 100 })
    expect(crumbs()).toEqual(['My artifacts', 'Folder 1', 'Folder 2'])
    expect(container.querySelector(`[data-crumb="${F(1)}"]`)?.getAttribute('href')).toBe(
      `/acme/artifacts?place=mine&folder=${F(1)}`
    )
    // Inside a folder the place is a link back to its top level, and New folder stays beside the breadcrumbs.
    expect(container.querySelector('[data-crumb="root"]')?.getAttribute('href')).toBe('/acme/artifacts?place=mine')
    expect(currentPlace()).toBe('My artifacts')
    expect(container.querySelector('[data-artifact-location-bar] [data-artifact-new-folder]')).toBeTruthy()
    // The open folder's name opens its actions; the bar has no separate actions button.
    const name = container.querySelector('[data-crumb="current"]')!
    expect(name.getAttribute('aria-current')).toBe('page')
    expect(name.getAttribute('aria-haspopup')).toBe('menu')
    expect(container.querySelector('[data-artifact-location-bar] [data-artifact-actions]')).toBeNull()
    await click(name)
    expect(actionKeys([...document.body.querySelectorAll('[data-anchored-flyout] [data-action]')])).toEqual([
      'share',
      'move',
      'rename',
      'delete'
    ])
    await click(document.querySelector('[data-anchored-flyout-backdrop]'))
    expect(container.querySelector('[data-artifacts-filters] [data-artifact-new-folder]')).toBeNull()
    expect(folderRows()).toEqual([F(3)])

    api.listArtifactFolders.mockClear()
    await renderView(`place=mine&folder=${F(2)}&type=page`)
    expect(api.listArtifacts).toHaveBeenLastCalledWith({ folderId: F(2), type: 'page' }, { orgId: 'org-1', limit: 25 })
    // A filter narrows the artifacts; folders have no type, so none are listed.
    expect(api.listArtifactFolders).not.toHaveBeenCalled()
  })

  it('switches place from inside a folder to that place’s top level', async () => {
    api.getArtifactFolder.mockResolvedValue(folder(2))
    api.listArtifacts.mockResolvedValue(page([]))
    await renderView(`place=mine&folder=${F(2)}`)
    await click(container.querySelector('[data-artifact-location-bar] [data-filter="place"]'))
    await click(document.querySelector('[data-option="shared"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts?place=shared', { scroll: false })
  })

  it('folds all but the last folder above the open one into one menu', async () => {
    api.getArtifactFolder.mockResolvedValue(
      folder(4, {
        path: [
          { id: F(1), name: 'Folder 1' },
          { id: F(2), name: 'Folder 2' },
          { id: F(3), name: 'Folder 3' }
        ]
      })
    )
    api.listArtifacts.mockResolvedValue(page([]))
    await renderView(`place=mine&folder=${F(4)}`)
    expect(crumbs()).toEqual(['My artifacts', 'Folder 3', 'Folder 4'])
    const more = container.querySelector('[data-crumb-more]')!
    expect(more.getAttribute('aria-label')).toBe('Show 2 more folders')
    expect(more.getAttribute('aria-haspopup')).toBe('menu')
    await click(more)
    expect(
      [...document.body.querySelectorAll('[data-anchored-flyout] [role="menuitem"]')].map((el) => [
        el.textContent,
        el.getAttribute('href')
      ])
    ).toEqual([
      ['Folder 1', `/acme/artifacts?place=mine&folder=${F(1)}`],
      ['Folder 2', `/acme/artifacts?place=mine&folder=${F(2)}`]
    ])

    api.getArtifactFolder.mockResolvedValue(
      folder(3, {
        path: [
          { id: F(1), name: 'Folder 1' },
          { id: F(2), name: 'Folder 2' }
        ]
      })
    )
    await renderView(`place=mine&folder=${F(3)}`)
    expect(container.querySelector('[data-crumb-more]')?.getAttribute('aria-label')).toBe('Show 1 more folder')
  })

  it('shows a shared folder whose parent the viewer cannot see without folder crumbs above it, under Shared with me', async () => {
    api.getArtifactFolder.mockResolvedValue(
      folder(5, { viewerIsOwner: false, role: 'viewer', permissions: noFolderRights })
    )
    api.listArtifacts.mockResolvedValue(page([]))
    await renderView(`folder=${F(5)}`)
    expect(crumbs()).toEqual(['Shared with me', 'Folder 5'])
    expect(container.querySelector('[data-crumb="root"]')?.getAttribute('href')).toBe('/acme/artifacts?place=shared')
    expect(state()).toBe('empty-folder')
    // A viewer cannot add to it.
    expect(container.querySelector('[data-artifact-new-folder]')).toBeNull()
  })

  it('lists shared folders in Shared with me, and names an artifact’s folder only when the viewer can see it', async () => {
    api.listArtifactFolders.mockResolvedValue({ folders: [folder(6, { viewerIsOwner: false })], nextCursor: null })
    api.listArtifacts.mockResolvedValue(
      page([row(1, { folder: { id: F(6), name: 'Launch' } }), row(2, { folder: null })])
    )
    await renderView('place=shared')
    expect(api.listArtifactFolders).toHaveBeenCalledWith({ place: 'shared' }, { orgId: 'org-1', limit: 100 })
    expect(container.querySelector(`[data-artifact-row="${id(1)}"] [data-artifact-row-folder]`)?.textContent).toBe(
      'In Launch'
    )
    expect(container.querySelector(`[data-artifact-row="${id(2)}"] [data-artifact-row-folder]`)).toBeNull()
  })

  it('says a folder that cannot be opened is not there, with a way back', async () => {
    api.getArtifactFolder.mockRejectedValue(new ApiError('folder not found', 404))
    api.listArtifacts.mockResolvedValue(page([]))
    await renderView(`place=mine&folder=${F(9)}`)
    expect(state()).toBe('folder-failed')
  })

  it('creates a folder in the open folder', async () => {
    api.getArtifactFolder.mockResolvedValue(folder(2))
    api.listArtifacts.mockResolvedValue(page([]))
    api.createArtifactFolder.mockResolvedValue(folder(7))
    await renderView(`place=mine&folder=${F(2)}`)
    await click(container.querySelector('[data-artifact-new-folder] button'))
    const dialog = document.body.querySelector('[data-artifact-dialog="create-folder"]')!
    await type(dialog.querySelector('input')!, '  Q4 reports ')
    const calls = api.listArtifactFolders.mock.calls.length
    await click(button(dialog, 'Create'))
    expect(api.createArtifactFolder).toHaveBeenCalledWith({ name: 'Q4 reports', parentId: F(2) })
    expect(api.listArtifactFolders.mock.calls.length).toBeGreaterThan(calls)
  })

  it.each([
    ['Notes', 'notes'],
    ['Meeting Notes', 'meeting-notes']
  ] as const)('offers only Open and Copy link on the %s folder (notes.md D12)', async (name, kind) => {
    const locked = {
      addTo: false,
      rename: false,
      share: false,
      move: false,
      transferOwnership: false,
      setEditorsCanShare: false,
      delete: false
    }
    api.listArtifactFolders.mockResolvedValue({
      folders: [
        folder(1, {
          name,
          kind,
          owner: null,
          viewerIsOwner: false,
          role: 'owner',
          permissions: locked
        })
      ],
      nextCursor: null
    })
    api.listArtifacts.mockResolvedValue(page([]))
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await renderView()
    const items = await openMenu(`[data-artifact-folder-row="${F(1)}"]`)
    expect(actionKeys(items)).toEqual(['open', 'copyLink'])
    await click(items.find((el) => el.getAttribute('data-action') === 'copyLink'))
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/acme/artifacts?place=all&folder=${F(1)}`)
  })

  it('renames a folder, and offers delete only to whom the CP allows, saying its content goes back to its owners', async () => {
    api.listArtifactFolders.mockResolvedValue({
      folders: [folder(1), folder(2, { permissions: { ...ownFolderRights, delete: false } })],
      nextCursor: null
    })
    api.listArtifacts.mockResolvedValue(page([]))
    api.renameArtifactFolder.mockResolvedValue(folder(1, { name: 'Renamed' }))
    api.deleteArtifactFolder.mockResolvedValue(undefined)
    await renderView()
    expect(actionKeys(await openMenu(`[data-artifact-folder-row="${F(2)}"]`))).toEqual([
      'open',
      'share',
      'move',
      'rename'
    ])
    await click(container.querySelector(`[data-artifact-folder-row="${F(2)}"] [data-artifact-actions]`))
    const items = await openMenu(`[data-artifact-folder-row="${F(1)}"]`)
    expect(actionKeys(items)).toEqual(['open', 'share', 'move', 'rename', 'delete'])
    await click(items.find((el) => el.getAttribute('data-action') === 'rename'))
    const rename = document.body.querySelector('[data-artifact-dialog="rename-folder"]')!
    await type(rename.querySelector('input')!, 'Renamed')
    await click(button(rename, 'Save'))
    expect(api.renameArtifactFolder).toHaveBeenCalledWith(F(1), 'Renamed')

    await click(
      (await openMenu(`[data-artifact-folder-row="${F(1)}"]`)).find((el) => el.getAttribute('data-action') === 'delete')
    )
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('deletes only the folder')
    expect(dialog.textContent).toContain('moves back to its owner’s top level')
    expect(api.deleteArtifactFolder).not.toHaveBeenCalled()
    await click(button(dialog, 'Delete folder'))
    expect(api.deleteArtifactFolder).toHaveBeenCalledWith(F(1))
  })

  it('moves an artifact after a dry run says who loses access', async () => {
    const target = folder(4, { name: 'Archive', path: [{ id: F(1), name: 'Team' }] })
    api.listArtifactFolders.mockImplementation(async (filters: { parentId?: string; place?: string }) =>
      filters.place || filters.parentId
        ? { folders: [], nextCursor: null }
        : { folders: [target, folder(8, { name: 'Read only', permissions: noFolderRights })], nextCursor: null }
    )
    api.listArtifacts.mockResolvedValue(
      page([row(1, { folder: { id: F(2), name: 'Launch' }, permissions: { ...all, move: true } })])
    )
    api.moveArtifact.mockImplementation(async (_id: string, input: { dryRun: boolean }) => ({
      dryRun: input.dryRun,
      losesAccess: [
        {
          folder: { id: F(2), name: 'Launch' },
          source: 'entry',
          principal: {
            kind: 'identity',
            identity: 'user:user-3',
            person: { userId: 'user-3', displayName: 'Ben', email: null, platform: null }
          },
          tier: null,
          role: 'editor'
        },
        {
          folder: { id: F(2), name: 'Launch' },
          source: 'generalAccess',
          principal: null,
          tier: 'organization',
          role: 'viewer'
        }
      ],
      artifact: null
    }))
    await renderView('place=shared')
    await click(
      (await openMenu(`[data-artifact-row="${id(1)}"]`)).find((el) => el.getAttribute('data-action') === 'move')
    )
    const dialog = document.body.querySelector('[data-artifact-dialog="move"]')!
    // Only folders the person can add to, beside the top level.
    expect(
      [...dialog.querySelectorAll('[data-move-destination]')].map((el) => el.getAttribute('data-move-destination'))
    ).toEqual(['top', F(4)])
    expect(dialog.querySelector(`[data-move-destination="${F(4)}"]`)?.textContent).toContain('Team')
    await click(dialog.querySelector(`[data-move-destination="${F(4)}"]`))
    await click(dialog.querySelector('[data-move-submit] button'))
    expect(api.moveArtifact).toHaveBeenCalledTimes(1)
    expect(api.moveArtifact).toHaveBeenCalledWith(id(1), { folderId: F(4), dryRun: true })
    const warning = dialog.querySelector('[data-move-warning]')!
    expect(warning.textContent).toContain('These people will lose access:')
    expect(warning.textContent).toContain('Ben · Editor · from Launch')
    expect(warning.textContent).toContain('Everyone in Acme · Viewer · from Launch')
    await click(dialog.querySelector('[data-move-confirm] button'))
    expect(api.moveArtifact).toHaveBeenLastCalledWith(id(1), { folderId: F(4), dryRun: false })
    expect(document.body.querySelector('[data-artifact-dialog="move"]')).toBeNull()
  })

  it('moves at once when no one loses access, and shows why a move was refused', async () => {
    api.listArtifactFolders.mockImplementation(async (filters: { parentId?: string; place?: string }) =>
      filters.place || filters.parentId
        ? { folders: [folder(1)], nextCursor: null }
        : { folders: [folder(1), folder(4)], nextCursor: null }
    )
    api.listArtifacts.mockResolvedValue(page([]))
    api.moveArtifactFolder.mockRejectedValueOnce(
      new ApiError('no', 403, 'ARTIFACT_MOVE_FORBIDDEN', { details: { reason: 'destination' } })
    )
    await renderView()
    await click(
      (await openMenu(`[data-artifact-folder-row="${F(1)}"]`)).find((el) => el.getAttribute('data-action') === 'move')
    )
    const dialog = document.body.querySelector('[data-artifact-dialog="move"]')!
    // A folder is never offered as a place inside itself, and it is already at the top level.
    expect(
      [...dialog.querySelectorAll('[data-move-destination]')].map((el) => el.getAttribute('data-move-destination'))
    ).toEqual([F(4)])
    await click(dialog.querySelector(`[data-move-destination="${F(4)}"]`))
    await click(dialog.querySelector('[data-move-submit] button'))
    expect(dialog.querySelector('[data-move-refused]')?.getAttribute('data-move-refused')).toBe('destination')
    expect(dialog.textContent).toContain('You need to be its owner or an editor')

    api.moveArtifactFolder.mockResolvedValue({ dryRun: true, losesAccess: [], folder: null })
    await click(dialog.querySelector('[data-move-submit] button'))
    expect(api.moveArtifactFolder.mock.calls.map(([, input]) => input)).toEqual([
      { parentId: F(4), dryRun: true },
      { parentId: F(4), dryRun: true },
      { parentId: F(4), dryRun: false }
    ])
    expect(document.body.querySelector('[data-artifact-dialog="move"]')).toBeNull()
  })

  it.each([
    { location: 'top-level', toRoot: true },
    { location: 'folder', toRoot: false }
  ])('refreshes the previously visited $location list after an artifact move', async ({ toRoot }) => {
    const target = folder(1)
    let folderId: string | null = toRoot ? target.id : null
    const artifact = row(1, { viewerIsOwner: true, permissions: { ...all, move: true } })
    const locatedArtifact = () => ({ ...artifact, folder: folderId ? { id: target.id, name: target.name } : null })
    api.getArtifactFolder.mockResolvedValue(target)
    api.listArtifactFolders.mockImplementation(async ({ parentId }: { parentId?: string }) => ({
      folders: parentId === target.id ? [] : [target],
      nextCursor: null
    }))
    api.listArtifacts.mockImplementation(async (filters: { folderId?: string }) =>
      page((filters.folderId ?? null) === folderId ? [locatedArtifact()] : [])
    )
    api.moveArtifact.mockImplementation(async (_id: string, input: { folderId: string | null; dryRun: boolean }) => {
      if (!input.dryRun) folderId = input.folderId
      return {
        dryRun: input.dryRun,
        losesAccess:
          toRoot && input.dryRun
            ? [
                {
                  folder: { id: target.id, name: target.name },
                  source: 'generalAccess',
                  principal: null,
                  tier: 'organization',
                  role: 'viewer'
                }
              ]
            : [],
        artifact: input.dryRun ? null : locatedArtifact()
      }
    })
    const follow = async (selector: string) => {
      const href = container.querySelector(selector)?.getAttribute('href')
      expect(href).toBeTruthy()
      await renderView(new URL(href!, window.location.origin).search, CONSOLE_SWR_CONFIG.dedupingInterval)
    }
    const folderLink = `[data-artifact-folder-row="${target.id}"] a`
    const rootCrumb = '[data-crumb="root"]'

    await renderView('', CONSOLE_SWR_CONFIG.dedupingInterval)
    if (!toRoot) await follow(folderLink)
    expect(rowIds()).toEqual([])
    await follow(toRoot ? folderLink : rootCrumb)
    expect(rowIds()).toEqual([artifact.id])
    const items = await openMenu(`[data-artifact-row="${artifact.id}"]`)
    await click(items.find((el) => el.getAttribute('data-action') === 'move'))
    const dialog = document.body.querySelector('[data-artifact-dialog="move"]')!
    await click(dialog.querySelector(`[data-move-destination="${toRoot ? 'top' : target.id}"]`))
    await click(dialog.querySelector('[data-move-submit] button'))
    if (toRoot) {
      expect(api.moveArtifact).toHaveBeenCalledExactlyOnceWith(artifact.id, { folderId: null, dryRun: true })
      await click(dialog.querySelector('[data-move-confirm] button'))
    }
    expect(api.moveArtifact).toHaveBeenLastCalledWith(artifact.id, {
      folderId: toRoot ? null : target.id,
      dryRun: false
    })
    expect(rowIds()).toEqual([])
    await follow(toRoot ? rootCrumb : folderLink)
    expect(rowIds()).toEqual([artifact.id])
  })

  it('offers the top level for a folder whose parent the person cannot see', async () => {
    // Shared with me lists a folder of theirs whose parent is hidden: its path is empty, yet it is not at the top level.
    api.listArtifactFolders.mockImplementation(async (filters: { parentId?: string; place?: string }) =>
      filters.place === 'shared'
        ? { folders: [folder(5, { path: [] })], nextCursor: null }
        : { folders: [folder(4)], nextCursor: null }
    )
    api.listArtifacts.mockResolvedValue(page([]))
    await renderView('place=shared')
    await click(
      (await openMenu(`[data-artifact-folder-row="${F(5)}"]`)).find((el) => el.getAttribute('data-action') === 'move')
    )
    const dialog = document.body.querySelector('[data-artifact-dialog="move"]')!
    expect(
      [...dialog.querySelectorAll('[data-move-destination]')].map((el) => el.getAttribute('data-move-destination'))
    ).toEqual(['top', F(4)])
  })

  it('keeps folders, breadcrumbs and New folder on a phone', async () => {
    env.mobile = true
    api.getArtifactFolder.mockResolvedValue(folder(2, { path: [{ id: F(1), name: 'Folder 1' }] }))
    api.listArtifactFolders.mockResolvedValue({ folders: [folder(3)], nextCursor: null })
    api.listArtifacts.mockResolvedValue(page([]))
    await renderView(`place=mine&folder=${F(2)}`)
    expect(crumbs()).toEqual(['My artifacts', 'Folder 1', 'Folder 2'])
    expect(folderRows()).toEqual([F(3)])
    expect(container.querySelector('[data-artifact-new-folder]')).toBeTruthy()
    // The open folder's name opens its actions in the bottom sheet.
    expect(container.querySelector('[data-artifact-location-bar] [data-artifact-actions]')).toBeNull()
    await click(container.querySelector('[data-artifact-location-bar] [data-folder-actions]'))
    expect(actionKeys([...container.querySelectorAll('[data-artifact-actions-sheet] [data-action]')])).toEqual([
      'share',
      'move',
      'rename',
      'delete'
    ])
  })
})
