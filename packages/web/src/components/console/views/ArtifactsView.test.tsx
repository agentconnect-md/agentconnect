// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrgArtifactDto, OrgArtifactPageDto, OrgArtifactShareDto } from '@/lib/artifact'

const api = vi.hoisted(() => ({
  listArtifacts: vi.fn(),
  listOrgArtifactShares: vi.fn(),
  deleteArtifact: vi.fn(),
  updateArtifact: vi.fn(),
  revokeArtifactShare: vi.fn(),
  resetArtifactShare: vi.fn(),
  getArtifact: vi.fn(),
  createArtifactFork: vi.fn()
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
  useOrgs: () => ({
    activeOrg: { id: 'org-1', name: 'Acme', slug: 'acme' },
    myRole: env.role,
    orgPath: (path: string) => `/acme${path}`
  })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({ agents: [{ id: AGENT, name: 'atlas', displayName: 'Atlas' }] })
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

async function renderView(search = '') {
  nav.search = search
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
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

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset()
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
    expect(container.textContent).toContain('No artifacts of yours yet')
    await renderView('place=shared')
    expect(container.textContent).toContain('Nothing shared with you yet')
    await renderView('place=org')
    expect(container.textContent).toContain('Nothing listed for the organization')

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
  const places = (nav: 'rail' | 'tabs') =>
    [...container.querySelectorAll(`[data-artifact-places="${nav}"] [data-artifact-place]`)].map((el) => [
      el.getAttribute('data-artifact-place'),
      el.textContent,
      el.getAttribute('aria-current')
    ])

  it('shows My artifacts, Shared with me and Organization as a rail and as phone tabs, marking the current one', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView('place=shared')
    const expected = [
      ['mine', 'My artifacts', null],
      ['shared', 'Shared with me', 'page'],
      ['org', 'Organization', null]
    ]
    expect(places('rail')).toEqual(expected)
    expect(places('tabs')).toEqual(expected)
    expect(container.querySelector('[data-scope]')).toBeNull()
    await click(container.querySelector('[data-artifact-places="tabs"] [data-artifact-place="mine"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts', { scroll: false })
  })

  it('adds Public links for an organization owner', async () => {
    env.role = 'owner'
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView('place=org')
    expect(places('rail').map(([place]) => place)).toEqual(['mine', 'shared', 'org', 'public'])
    await click(container.querySelector('[data-artifact-places="rail"] [data-artifact-place="public"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts?tab=public&place=org', { scroll: false })
  })
})

describe('ArtifactsView list', () => {
  it('draws every column, naming organization owners for an ownerless artifact', async () => {
    api.listArtifacts.mockResolvedValue(
      page([
        row(1, { shared: { any: true, public: true }, latest: { ...row(1).latest, fileCount: 3, totalBytes: 4096 } }),
        row(2, { owner: null, kind: 'pdf' })
      ])
    )
    await renderView()
    const [first, second] = [...container.querySelectorAll('[data-artifact-row]')]
    expect(first!.textContent).toContain('Artifact 1')
    expect(first!.textContent).toContain('Page')
    expect(first!.textContent).toContain('Atlas')
    expect(first!.textContent).toContain('Grace')
    expect(first!.textContent).toContain('4.0 KB')
    expect(first!.textContent).toContain('3 files')
    expect(first!.textContent).toContain('Public link')
    expect(second!.textContent).toContain('PDF')
    expect(second!.textContent).toContain('Organization owners')
    expect(second!.textContent).toContain('Not shared')
    expect(first!.querySelector('a')?.getAttribute('href')).toBe(`/acme/artifacts/${id(1)}`)
  })

  it('passes the URL’s place and filters to the list route, and opens on My artifacts', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView(`place=shared&agent=${AGENT}&type=page&public=1`)
    expect(api.listArtifacts).toHaveBeenCalledWith(
      { place: 'shared', agentId: AGENT, type: 'page', publiclyShared: true },
      { orgId: 'org-1', limit: 25 }
    )
    api.listArtifacts.mockClear()
    await renderView()
    expect(api.listArtifacts).toHaveBeenCalledWith({ place: 'mine' }, { orgId: 'org-1', limit: 25 })
  })

  it('writes a place or filter change to the URL, keeping the other', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView('type=page')
    await click(container.querySelector('[data-artifact-places="rail"] [data-artifact-place="org"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts?place=org&type=page', { scroll: false })
    await click(container.querySelector('[data-filter="public"]'))
    expect(nav.replace).toHaveBeenLastCalledWith('/acme/artifacts?type=page&public=1', { scroll: false })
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
  it('gives a member who can view only open, revisions and share', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1)]))
    await renderView()
    expect(actionKeys(await openMenu('[data-artifact-row]'))).toEqual(['open', 'revisions', 'share'])
  })

  it('gives the owner the session link, rename and delete', async () => {
    api.listArtifacts.mockResolvedValue(
      page([row(1, { viewerIsOwner: true, permissions: all, originSessionVisible: true })])
    )
    await renderView()
    const items = await openMenu('[data-artifact-row]')
    expect(actionKeys(items)).toEqual(['open', 'revisions', 'share', 'session', 'rename', 'delete'])
    expect(items.find((el) => el.getAttribute('data-action') === 'session')?.getAttribute('href')).toBe(
      '/acme/sessions/session-1'
    )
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
    await click(container.querySelector('[data-artifact-actions]'))
    const sheet = container.querySelector('[data-artifact-actions-sheet]')
    expect(sheet).toBeTruthy()
    expect(actionKeys([...sheet!.querySelectorAll('[data-action]')])).toEqual(['open', 'revisions', 'share'])
  })
})

describe('ArtifactsView Edit with agent (artifacts.md §11.7)', () => {
  const editable = { action: 'edit' as const, reason: null, agentId: AGENT, session: null }

  it('puts Edit with agent after Open and opens a new session with the composer filled in', async () => {
    api.listArtifacts.mockResolvedValue(page([row(1, { edit: editable })]))
    await renderView()
    const items = await openMenu('[data-artifact-row]')
    expect(actionKeys(items)).toEqual(['open', 'edit', 'revisions', 'share'])
    await click(items.find((el) => el.getAttribute('data-action') === 'edit'))
    expect(pg.setInput).toHaveBeenCalledWith(`pg_${AGENT}_new`, `Update artifact \`${id(1)}\` (latest revision r2): `)
    expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_${AGENT}_new?artifact=${id(1)}`)
  })

  it('keeps Edit for an editor whose producing agent was deleted, and opens a new chat with the agent they pick', async () => {
    api.listArtifacts.mockResolvedValue(
      page([row(1, { edit: { action: 'edit', reason: 'agent-deleted', agentId: null, session: null } })])
    )
    await renderView()
    const items = await openMenu('[data-artifact-row]')
    expect(actionKeys(items)).toEqual(['open', 'edit', 'revisions', 'share'])
    await click(items.find((el) => el.getAttribute('data-action') === 'edit'))
    const dialog = document.body.querySelector('[data-artifact-dialog="edit-agent"]')!
    expect(dialog.textContent).toContain('The agent that created this artifact was deleted')
    const confirm = [...dialog.querySelectorAll('.modalfoot button')].find((el) => el.textContent === 'Open chat')!
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    await click(dialog.querySelector(`[data-pick-agent="${AGENT}"]`))
    await click(confirm)
    expect(api.createArtifactFork).not.toHaveBeenCalled()
    expect(pg.setInput).toHaveBeenCalledWith(`pg_${AGENT}_new`, `Update artifact \`${id(1)}\` (latest revision r2): `)
    expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_${AGENT}_new?artifact=${id(1)}`)
  })

  it('picks an agent for Edit when the default one is not in the person’s roster', async () => {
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

  it('offers Edit in the phone’s bottom sheet and opens the chat without the dock', async () => {
    env.mobile = true
    api.listArtifacts.mockResolvedValue(page([row(1, { edit: editable })]))
    await renderView()
    await click(container.querySelector('[data-artifact-actions]'))
    const sheet = container.querySelector('[data-artifact-actions-sheet]')!
    expect(actionKeys([...sheet.querySelectorAll('[data-action]')])).toEqual(['open', 'edit', 'revisions', 'share'])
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
    expect(container.querySelector('[data-artifact-place="public"]')).toBeNull()
    expect(api.listOrgArtifactShares).not.toHaveBeenCalled()
    expect(rowIds()).toEqual([id(1)])
  })

  it('lists public links for an organization owner, with revoke and delete even where they cannot open', async () => {
    env.role = 'owner'
    api.listOrgArtifactShares.mockResolvedValue({ shares: [share(1, false), share(2, true)], nextCursor: null })
    api.revokeArtifactShare.mockResolvedValue(undefined)
    await renderView('tab=public')
    expect(
      container
        .querySelector('[data-artifact-places="rail"] [data-artifact-place="public"]')
        ?.getAttribute('aria-current')
    ).toBe('page')
    const [hidden, visible] = [...container.querySelectorAll('[data-public-share]')]
    expect(hidden!.textContent).toContain('Shared 1')
    expect(hidden!.textContent).toContain('Organization owners')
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

  it('shows the empty public-links state', async () => {
    env.role = 'owner'
    api.listOrgArtifactShares.mockResolvedValue({ shares: [], nextCursor: null })
    await renderView('tab=public')
    expect(state()).toBe('empty')
  })
})
