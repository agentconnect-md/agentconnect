// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true,"navigation":{"disableChildFrameNavigation":true}}}

import { MessageChannel as NodeChannel } from 'node:worker_threads'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { SWRConfig, useSWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactDto, ArtifactRevisionDto } from '@/lib/artifact'

const api = vi.hoisted(() => ({
  getArtifact: vi.fn(),
  getArtifactRevision: vi.fn(),
  getArtifactFolder: vi.fn(),
  listArtifactShares: vi.fn(),
  updateArtifact: vi.fn()
}))
const nav = vi.hoisted(() => ({ search: '', replace: vi.fn(), push: vi.fn() }))
const pg = vi.hoisted(() => ({ open: vi.fn(), setInput: vi.fn() }))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getArtifact: api.getArtifact,
  getArtifactRevision: api.getArtifactRevision,
  getArtifactFolder: api.getArtifactFolder,
  listArtifactShares: api.listArtifactShares,
  updateArtifact: api.updateArtifact
}))
vi.mock('@/lib/artifact-download', () => ({
  memberFileUrl: (_id: string, revision: number) => ({ revision }),
  fetchArtifactFile: async (fileUrl: { revision: number }, file: { mediaType: string }) =>
    new Blob([`body of r${fileUrl.revision}`], { type: file.mediaType }),
  downloadArtifactRevision: vi.fn(),
  downloadArtifactFiles: vi.fn()
}))
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: ID }),
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => `/acme/artifacts/${ID}`,
  useRouter: () => ({ replace: nav.replace, push: nav.push, back: vi.fn() })
}))
vi.mock('@/components/console/PlaygroundProvider', () => ({
  usePlayground: () => ({ openPlayground: pg.open, setPgInput: pg.setInput })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({ agents: [{ id: AGENT, name: 'atlas', displayName: 'Atlas', runtime: 'claude' }] })
}))
vi.mock('@/components/marks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/marks')>()),
  AgentIconView: () => <span data-agent-icon="" />
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1', name: 'Acme' }, orgPath: (path: string) => `/acme${path}` })
}))
vi.mock('@/components/console/Shell', () => ({ useCrumbSlot: () => ({ register: () => undefined }) }))
vi.mock('@/components/console/search-open', () => ({ useSearchOpen: () => () => undefined }))

import { ApiError } from '@/lib/api'
import ArtifactView from './ArtifactView'
import { requestedRevision } from '@/lib/artifact'
import { consoleKeys } from '@/lib/swr-keys'
import { PATH_SYNC_MS } from '@/lib/artifact-content/viewer-path'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const AGENT = '7d0c6c1e-3f0a-4b8e-9f51-0a1b2c3d4e5f'
const summary = (number: number, agent: string) => ({
  number,
  entry: 'notes.txt',
  entryMediaType: 'text/plain',
  fileCount: 1,
  totalBytes: 10,
  producedBy: { agentId: 'agent-1', name: agent },
  producedInSessionId: 'session-1',
  createdAt: `2026-11-2${number}T10:00:00.000Z`
})
const ARTIFACT: ArtifactDto = {
  id: ID,
  title: 'Release notes',
  notes: false,
  audience: { visibility: 'org', externalProvider: null, editorsAgentId: null },
  owner: null,
  viewerIsOwner: true,
  role: 'owner',
  sharing: {
    owner: null,
    generalAccess: { tier: 'organization', role: 'viewer', listed: true },
    editorsCanShare: true,
    conversation: null,
    entries: []
  },
  permissions: {
    rename: true,
    changeAudience: true,
    sharePublic: true,
    revokeShares: true,
    share: true,
    transferOwnership: true,
    setEditorsCanShare: true,
    delete: true,
    moderateLinks: true
  },
  originSessionId: 'session-1',
  originSessionVisible: true,
  latestRevision: 3,
  forkedFrom: null,
  createdAt: '2026-11-21T10:00:00.000Z',
  updatedAt: '2026-11-23T10:00:00.000Z',
  edit: { action: 'edit', reason: null, agentId: AGENT, session: null },
  revisions: [summary(3, 'Atlas'), summary(2, 'Hermes')]
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

async function settle() {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

// The page's own SWR cache, which a refresh revalidates as a focus or reconnect would.
let swr: ReturnType<typeof useSWRConfig> | undefined
function GrabSwr() {
  swr = useSWRConfig()
  return null
}

async function renderView(search: string) {
  nav.search = search
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
        <ArtifactView />
        <GrabSwr />
      </SWRConfig>
    )
  })
  await settle()
}

beforeEach(() => {
  window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net' }
  api.getArtifact.mockReset().mockResolvedValue(ARTIFACT)
  api.getArtifactRevision.mockReset().mockImplementation(async (_id: string, number: number) => ({
    ...summary(number, number === 3 ? 'Atlas' : 'Hermes'),
    artifactId: ID,
    latestRevision: 3,
    manifest: {
      entry: 'notes.txt',
      files: [{ path: 'notes.txt', sha256: '0'.repeat(64), bytes: 10, mediaType: 'text/plain' }]
    }
  }))
  api.listArtifactShares.mockReset().mockResolvedValue([])
  api.getArtifactFolder.mockReset()
  nav.replace.mockReset()
  nav.push.mockReset()
  pg.open.mockReset().mockReturnValue(`pg_${AGENT}_new`)
  pg.setInput.mockReset()
  sessionStorage.clear()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  delete window.__AC_ENV
  act(() => root.unmount())
  container.remove()
})

describe('requestedRevision', () => {
  it('accepts only a positive revision number', () => {
    expect(requestedRevision('2')).toBe(2)
    expect(requestedRevision(null)).toBeUndefined()
    expect(requestedRevision('0')).toBeUndefined()
    expect(requestedRevision('2abc')).toBeUndefined()
  })
})

describe('ArtifactView', () => {
  it('keeps a delayed manifest read loading until the content arrives', async () => {
    const pending = deferred<ArtifactRevisionDto>()
    const revision = await api.getArtifactRevision(ID, 3)
    api.getArtifactRevision.mockReturnValue(pending.promise)
    await renderView('')
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(container.textContent).not.toContain('couldn’t be loaded')
    await act(async () => pending.resolve(revision))
    await settle()
    expect(container.querySelector('pre code')!.textContent).toBe('body of r3')
    expect(container.textContent).not.toContain('couldn’t be loaded')
  })

  describe.each(['metadata', 'manifest'] as const)('a failed %s read', (stage) => {
    const fetcher = () => (stage === 'metadata' ? api.getArtifact : api.getArtifactRevision)
    const loading = () => container.querySelector('.loadfill, [aria-busy="true"]') !== null
    const problem = () => container.querySelector('[data-load-problem]')
    const pass = async (ms: number) => {
      for (let i = 0; i < ms; i += 500) await act(async () => await vi.advanceTimersByTimeAsync(500))
    }
    const open = async () => {
      await act(async () => {
        root.render(
          <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
            <ArtifactView />
          </SWRConfig>
        )
      })
      await pass(500)
    }
    beforeEach(() => {
      nav.search = ''
      vi.useFakeTimers()
    })
    afterEach(() => vi.useRealTimers())

    it('stays loading and opens by itself once the read works', async () => {
      fetcher()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockRejectedValueOnce(new ApiError('unavailable', 503))
      await open()
      expect(loading()).toBe(true)
      expect(problem()).toBeNull()
      await pass(5_000)
      expect(container.querySelector('pre code')!.textContent).toBe('body of r3')
    })

    it('gives up after a bounded number of reads, and Try again opens it', async () => {
      const works = fetcher().getMockImplementation()!
      fetcher().mockImplementation(async () => {
        throw new ApiError('unavailable', 503)
      })
      await open()
      await pass(150_000)
      expect(problem()!.getAttribute('data-load-problem')).toBe('server')
      expect(loading()).toBe(false)
      const calls = fetcher().mock.calls.length
      expect(calls).toBeLessThanOrEqual(8)
      await pass(120_000)
      expect(fetcher()).toHaveBeenCalledTimes(calls)
      fetcher().mockImplementation(works)
      const again = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!
      await act(async () => again.click())
      await pass(500)
      expect(container.querySelector('pre code')!.textContent).toBe('body of r3')
    })

    it('says at once what a refusal means, and asks once', async () => {
      fetcher().mockRejectedValue(new ApiError('not found', 404))
      await open()
      expect(container.textContent).toContain('may have been deleted, or you may not have access')
      expect(container.textContent).not.toContain('Try again')
      await pass(60_000)
      expect(fetcher()).toHaveBeenCalledTimes(1)
    })
  })

  it('keeps a loaded revision visible during a failed background refresh', async () => {
    await renderView('')
    const pending = deferred<ArtifactRevisionDto>()
    api.getArtifactRevision.mockReturnValue(pending.promise)
    let retry: Promise<unknown>
    await act(async () => {
      retry = swr!.mutate(consoleKeys.artifactRevision('org-1', ID, 3))
    })
    await settle()
    expect(container.querySelector('pre code')!.textContent).toBe('body of r3')
    await act(async () => {
      pending.reject(new ApiError('unavailable', 503))
      await retry
    })
    await settle()
    expect(container.querySelector('pre code')!.textContent).toBe('body of r3')
    expect(container.textContent).not.toContain('couldn’t be loaded')
  })

  it('opens the latest revision without a revision in the URL', async () => {
    await renderView('')
    expect(api.getArtifactRevision).toHaveBeenCalledWith(ID, 3)
    expect(container.querySelector('h1')!.textContent).toBe('Release notes')
    expect(container.querySelector('pre code')!.textContent).toBe('body of r3')
  })

  describe('the header, laid out like a session’s (artifacts.md §11.3)', () => {
    const header = () => container.querySelector('[data-artifact-header]')!
    const detail = (key: string) => document.querySelector(`[data-artifact-detail="${key}"]`)
    // Details is a popover: its rows exist once it is open.
    const openDetails = async () =>
      act(async () => header().querySelector<HTMLButtonElement>('[data-artifact-details]')!.click())

    it('renames the artifact in place for whoever may rename it', async () => {
      api.updateArtifact.mockReset().mockResolvedValue({ ...ARTIFACT, title: 'Launch notes' })
      await renderView('')
      await act(async () => header().querySelector<HTMLButtonElement>('button[aria-label="Rename"]')!.click())
      const input = header().querySelector('input')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Launch notes')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      await settle()
      expect(api.updateArtifact).toHaveBeenCalledWith(ID, { title: 'Launch notes' })
      expect(header().querySelector('h1')!.textContent).toBe('Launch notes')
    })

    it('offers no rename to a viewer who may not rename it', async () => {
      api.getArtifact.mockResolvedValue({ ...ARTIFACT, permissions: { ...ARTIFACT.permissions, rename: false } })
      await renderView('')
      expect(header().querySelector('button[aria-label="Rename"]')).toBeNull()
    })

    it('runs the divider from the nav’s edge to the page’s, with no dock and no room for a Panels toggle', async () => {
      await renderView('')
      const column = container.querySelector('[data-artifact-column]')!
      expect(column.classList.contains('desktop:before:-left-[30px]')).toBe(true)
      expect(column.classList.contains('desktop:before:-right-[30px]')).toBe(true)
      expect(header().classList.contains('desktop:max-wide:pr-11')).toBe(false)
      expect(header().querySelector('button[aria-label="Share"]')).not.toBeNull()
      expect(header().querySelector('button[aria-label="Download"]')).not.toBeNull()
    })

    it('shows the producing agent’s card and keeps who can see it, the time and links behind Details', async () => {
      api.getArtifact.mockResolvedValue({
        ...ARTIFACT,
        revisions: [{ ...summary(3, 'Atlas'), producedBy: { agentId: AGENT, name: 'Atlas' } }, summary(2, 'Hermes')]
      })
      await renderView('')
      expect(header().querySelector('[data-header-people]')?.getAttribute('aria-label')).toContain('Atlas')
      // No info line: the details live in the popover, which opens when Details is hovered, focused or tapped.
      const details = header().querySelector<HTMLButtonElement>('[data-artifact-details]')!
      expect(details.getAttribute('aria-expanded')).toBe('false')
      expect(detail('access')).toBeNull()
      await openDetails()
      expect(details.getAttribute('aria-expanded')).toBe('true')
      expect(detail('access')!.closest('[role="dialog"]')?.id).toBe(details.getAttribute('aria-controls'))
      expect(detail('access')?.textContent).toContain('Everyone in Acme')
      expect(detail('updated')).not.toBeNull()
      expect(detail('agent')).toBeNull()
    })

    it('names Anyone with the link from general access, not the pre-sharing audience, with no separate Links row', async () => {
      api.getArtifact.mockResolvedValue({
        ...ARTIFACT,
        audience: { visibility: 'private', externalProvider: null, editorsAgentId: null },
        sharing: { ...ARTIFACT.sharing, generalAccess: { tier: 'link', role: 'viewer', listed: false } }
      })
      api.listArtifactShares.mockResolvedValue([
        { id: 'share-1', artifactId: ID, kind: 'latest', revision: null, audience: 'public', live: true, legacy: false }
      ])
      await renderView('')
      await openDetails()
      expect(detail('access')?.textContent).toContain('Anyone with the link')
      expect(detail('access')?.textContent).not.toContain('Private')
      expect(detail('links')).toBeNull()
    })

    it('links first in Details to the session it was created in', async () => {
      await renderView('')
      await openDetails()
      const rows = [...document.querySelectorAll('[data-artifact-detail]')]
      expect(rows[0]?.getAttribute('data-artifact-detail')).toBe('origin')
      expect(rows[0]?.textContent).toContain('Created in')
      expect(rows[0]?.querySelector('a')?.getAttribute('href')).toBe('/acme/sessions/session-1')
    })

    it('leaves the session out of Details once it is gone or the person cannot open it', async () => {
      api.getArtifact.mockResolvedValue({ ...ARTIFACT, originSessionVisible: false })
      await renderView('')
      await openDetails()
      expect(detail('origin')).toBeNull()
      expect(detail('access')).not.toBeNull()
    })

    it('names in Details an agent the console does not know, for the revision shown', async () => {
      await renderView('revision=2')
      await openDetails()
      expect(header().querySelector('[data-header-people]')).toBeNull()
      expect(detail('agent')?.textContent).toContain('Hermes')
    })

    it('puts a fork’s source in a chip beside the title', async () => {
      api.getArtifact.mockResolvedValue({
        ...ARTIFACT,
        forkedFrom: { artifactId: '5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f', revision: 2, title: 'Launch plan' }
      })
      await renderView('')
      const fork = header().querySelector('[data-artifact-fork-of="visible"]')!
      expect(fork.textContent).toBe('Fork of Launch plan')
      expect(fork.querySelector('a')!.getAttribute('href')).toBe('/acme/artifacts/5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f')
    })

    describe('the place and folders before the title', () => {
      const REPORTS = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
      const Q4 = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a'
      const crumbs = () =>
        [...header().querySelectorAll('[data-artifact-breadcrumbs] a')].map((a) => [
          a.textContent,
          a.getAttribute('href')
        ])

      it('names My artifacts for the person’s own artifact at the top level', async () => {
        await renderView('')
        expect(crumbs()).toEqual([['My artifacts', '/acme/artifacts?place=mine']])
        expect(header().querySelector('h1')!.textContent).toBe('Release notes')
        expect(api.getArtifactFolder).not.toHaveBeenCalled()
      })

      it('names Shared with me for someone else’s, and no folder the person cannot view', async () => {
        api.getArtifact.mockResolvedValue({ ...ARTIFACT, viewerIsOwner: false, role: 'viewer', folder: null })
        await renderView('')
        expect(crumbs()).toEqual([['Shared with me', '/acme/artifacts?place=shared']])
      })

      it('links each folder down to its own, under the place the folder is listed in', async () => {
        api.getArtifact.mockResolvedValue({ ...ARTIFACT, folder: { id: Q4, name: 'Q4' } })
        const folder = (id: string, name: string, path: { id: string; name: string }[]) => ({
          id,
          name,
          path,
          owner: null,
          viewerIsOwner: false,
          role: 'editor',
          sharing: ARTIFACT.sharing,
          kind: null
        })
        api.getArtifactFolder.mockImplementation(async (id: string) =>
          id === Q4 ? folder(Q4, 'Q4', [{ id: REPORTS, name: 'Reports' }]) : folder(REPORTS, 'Reports', [])
        )
        await renderView('')
        expect(api.getArtifactFolder).toHaveBeenCalledWith(Q4)
        // The folders above the artifact's own fold into one menu; the path comes before the title.
        expect(crumbs()).toEqual([
          ['Shared with me', '/acme/artifacts?place=shared'],
          ['Q4', `/acme/artifacts?folder=${Q4}`]
        ])
        const path = header().querySelector('[data-artifact-breadcrumbs]')!
        expect(path.getAttribute('aria-label')).toBe('Folder path')
        const title = header().querySelector('h1')!
        expect(title.textContent).toBe('Release notes')
        expect(title.getAttribute('title')).toBe('Release notes')
        expect(path.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        const more = path.querySelector('[data-crumb-more]')!
        expect(more.getAttribute('aria-label')).toBe('Show 1 more folder')
        await act(async () => (more as HTMLElement).click())
        expect(
          [...document.body.querySelectorAll('[data-anchored-flyout] [role="menuitem"]')].map((el) => [
            el.textContent,
            el.getAttribute('href')
          ])
        ).toEqual([['Reports', `/acme/artifacts?folder=${REPORTS}`]])
      })

      it('keeps its own folder when the folder’s read fails', async () => {
        api.getArtifact.mockResolvedValue({ ...ARTIFACT, folder: { id: Q4, name: 'Q4' } })
        api.getArtifactFolder.mockRejectedValue(new ApiError('folder not found', 404))
        await renderView('')
        expect(crumbs()).toEqual([
          ['My artifacts', '/acme/artifacts?place=mine'],
          ['Q4', `/acme/artifacts?folder=${Q4}`]
        ])
      })
    })
  })

  it('opens the revision the URL pins and offers the newer one', async () => {
    await renderView('revision=2')
    expect(api.getArtifactRevision).toHaveBeenCalledWith(ID, 2)
    // The revision's agent is named in Details.
    await act(async () => container.querySelector<HTMLButtonElement>('[data-artifact-details]')!.click())
    expect(document.body.textContent).toContain('Hermes')
    expect(container.textContent).toContain('A newer revision (r3) is available.')
    const latest = [...container.querySelectorAll('button')].find((b) => b.textContent === 'View latest')!
    await act(async () => latest.click())
    expect(nav.replace).toHaveBeenCalledWith(`/acme/artifacts/${ID}?revision=3`, { scroll: false })
  })

  it('switches revisions from the menu, which lists each with its agent, and writes the choice to the URL', async () => {
    await renderView('revision=3')
    const menuButton = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
    expect(menuButton.title).toBe('Revision 3')
    await act(async () => menuButton.click())
    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('Revision 3'),
      expect.stringContaining('Revision 2')
    ])
    expect(items[1]!.textContent).toContain('Hermes')
    expect(items[0]!.getAttribute('aria-checked')).toBe('true')
    await act(async () => items[1]!.click())
    expect(nav.replace).toHaveBeenCalledWith(`/acme/artifacts/${ID}?revision=2`, { scroll: false })
  })

  it('drops the site page from the URL when the revision changes', async () => {
    await renderView('revision=2&path=%2Fdocs%2Fabout.html')
    const latest = [...container.querySelectorAll('button')].find((b) => b.textContent === 'View latest')!
    await act(async () => latest.click())
    expect(nav.replace).toHaveBeenCalledWith(`/acme/artifacts/${ID}?revision=3`, { scroll: false })
  })

  it('opens the site page the URL names and keeps the page shown in the URL', async () => {
    vi.stubGlobal('MessageChannel', NodeChannel)
    api.getArtifactRevision.mockImplementation(async (_id: string, number: number) => ({
      ...summary(number, 'Atlas'),
      entry: 'index.html',
      entryMediaType: 'text/html',
      artifactId: ID,
      latestRevision: 3,
      manifest: {
        entry: 'index.html',
        files: [{ path: 'index.html', sha256: '0'.repeat(64), bytes: 10, mediaType: 'text/html' }]
      }
    }))
    window.history.replaceState(null, '', `/acme/artifacts/${ID}?revision=3&path=%2Fdocs%2Fabout.html`)
    await renderView('revision=3&path=%2Fdocs%2Fabout.html')
    const frame = container.querySelector('iframe')!
    const origin = `https://a${ID.replaceAll('-', '')}r3.example-usercontent.net`
    expect(frame.getAttribute('src')).toBe(`${origin}/__ac/shim`)
    const shim = { postMessage: vi.fn() }
    Object.defineProperty(frame, 'contentWindow', { configurable: true, get: () => shim })
    const send = (data: unknown) => {
      const event = new MessageEvent('message', { data, origin })
      Object.defineProperty(event, 'source', { value: shim })
      act(() => void window.dispatchEvent(event))
    }
    send({ t: 'ready' })
    expect(shim.postMessage.mock.calls[0]![0]).toEqual({ t: 'port', entry: '/docs/about.html' })
    send({ t: 'path', path: '/app/settings?tab=2' })
    await act(async () => await new Promise((resolve) => setTimeout(resolve, PATH_SYNC_MS + 50)))
    expect(window.location.search).toBe(`?revision=3&path=${encodeURIComponent('/app/settings?tab=2')}`)
    send({ t: 'path', path: '/index.html' })
    await act(async () => await new Promise((resolve) => setTimeout(resolve, PATH_SYNC_MS + 50)))
    expect(window.location.search).toBe('?revision=3')
    for (const call of shim.postMessage.mock.calls) for (const port of call[2] ?? []) port.close()
    vi.unstubAllGlobals()
  })

  it('opens the latest with a notice when the URL’s revision is no longer kept', async () => {
    await renderView('revision=1')
    expect(api.getArtifactRevision).toHaveBeenCalledWith(ID, 3)
    expect(container.textContent).toContain('Revision 1 is no longer kept, so the latest revision (r3) is shown.')
  })

  it('shows one neutral unavailable page for a deleted artifact or one the viewer cannot see', async () => {
    api.getArtifact.mockRejectedValue(new ApiError('artifact not found', 404))
    await renderView('revision=2')
    expect(container.textContent).toContain('Artifact unavailable')
    expect(container.textContent).toContain('may have been deleted, or you may not have access')
    expect(api.getArtifactRevision).not.toHaveBeenCalled()
  })

  it('says artifacts are not enabled, without reading anything, on a deployment without them', async () => {
    window.__AC_ENV = {}
    await renderView('?revision=2')
    const notice = container.querySelector('[data-testid="artifacts-not-enabled"]')!
    expect(notice.textContent).toContain('Artifacts are not enabled on this deployment')
    expect(notice.querySelector('a')!.getAttribute('href')).toBe('/acme/home')
    expect(api.getArtifact).not.toHaveBeenCalled()
  })

  it('says the same when the Control Plane answers that artifacts are not enabled', async () => {
    api.getArtifact.mockRejectedValue(new ApiError('not enabled', 409, 'ARTIFACTS_NOT_ENABLED'))
    await renderView('')
    expect(container.querySelector('[data-testid="artifacts-not-enabled"]')).not.toBeNull()
  })

  describe('following a newer revision read on a refresh (artifacts.md §11.4)', () => {
    const revised = { ...ARTIFACT, latestRevision: 4, revisions: [summary(4, 'Atlas'), ...ARTIFACT.revisions] }
    async function refresh() {
      api.getArtifact.mockResolvedValue(revised)
      await act(async () => {
        await swr!.mutate(consoleKeys.artifact('org-1', ID))
      })
      await settle()
    }

    it('moves a page pinned to the latest revision to the newer one', async () => {
      await renderView('revision=3')
      await refresh()
      expect(nav.replace).toHaveBeenCalledWith(`/acme/artifacts/${ID}?revision=4`, { scroll: false })
    })

    it('shows the newer one with a notice when the URL names no revision', async () => {
      await renderView('')
      await refresh()
      expect(api.getArtifactRevision).toHaveBeenLastCalledWith(ID, 4)
      expect(container.textContent).toContain('Updated to r4.')
      expect(nav.replace).not.toHaveBeenCalled()
    })

    it('keeps a chosen older revision and offers the newer one', async () => {
      await renderView('revision=2')
      await refresh()
      expect(nav.replace).not.toHaveBeenCalled()
      expect(container.textContent).toContain('A newer revision (r4) is available.')
      expect(container.textContent).not.toContain('Updated to')
    })
  })

  describe('Open session and Fork (artifacts.md §11.7)', () => {
    const editButton = () => container.querySelector('[data-artifact-edit]')
    const clickEdit = async () => {
      await act(async () => {
        ;(editButton()!.querySelector('button') as HTMLButtonElement).click()
      })
      await settle()
    }

    it('offers Open session on the latest revision and, with nothing to return to, opens a new one with the composer filled in, not sent', async () => {
      await renderView('')
      expect(editButton()?.getAttribute('data-artifact-edit')).toBe('edit')
      expect(editButton()!.textContent).toBe('Open session')
      expect(editButton()!.querySelector('button')!.getAttribute('aria-label')).toBe('Open session')
      // The Sessions entry's icon.
      expect(editButton()!.querySelector('svg.lucide-messages-square')).not.toBeNull()
      await clickEdit()
      const text = `Update artifact \`${ID}\` (latest revision r3): `
      expect(pg.setInput).toHaveBeenCalledWith(`pg_${AGENT}_new`, text)
      expect(sessionStorage.getItem(`ac.composerDraft.pg:${AGENT}`)).toBe(text)
      expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_${AGENT}_new?artifact=${ID}`)
    })

    it('returns to the person’s own conversation with the artifact beside it, leaving its composer alone', async () => {
      api.getArtifact.mockResolvedValue({
        ...ARTIFACT,
        edit: { action: 'edit', reason: null, agentId: AGENT, session: { id: 'pg_mine', conversationId: 'conv-1' } }
      })
      await renderView('')
      expect(editButton()!.textContent).toBe('Open session')
      await clickEdit()
      expect(nav.push).toHaveBeenCalledWith(`/acme/sessions/pg_mine?artifact=${ID}`)
      expect(pg.open).not.toHaveBeenCalled()
      expect(pg.setInput).not.toHaveBeenCalled()
      expect(document.body.querySelector('[data-artifact-dialog]')).toBeNull()
    })

    it('makes an older revision Fork, saying it cannot be changed', async () => {
      await renderView('revision=2')
      expect(editButton()?.getAttribute('data-artifact-edit')).toBe('fork')
      await clickEdit()
      const dialog = document.body.querySelector('[data-artifact-dialog="fork"]')!
      expect(dialog.textContent).toContain('Older revisions can’t be edited. This will fork revision 2')
      expect(dialog.textContent).toContain('It will open alongside a new session with Atlas.')
      expect(dialog.querySelector('[role="radiogroup"]')).toBeNull()
    })

    it('shows neither button to someone the CP gives none', async () => {
      api.getArtifact.mockResolvedValue({
        ...ARTIFACT,
        edit: { action: 'none', reason: null, agentId: null, session: null }
      })
      await renderView('revision=2')
      expect(editButton()).toBeNull()
    })
  })
})
