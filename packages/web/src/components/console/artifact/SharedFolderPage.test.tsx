// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://console.example.test/share/folders/tok"}

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SharedArtifactFolderDto, SharedFolderArtifactDto } from '@/lib/artifact'

const api = vi.hoisted(() => ({ folder: vi.fn(), artifact: vi.fn() }))
const bytes = vi.hoisted(() => ({ fetch: vi.fn(), url: vi.fn() }))

vi.mock(import('@/lib/api'), async (importOriginal) => ({
  ...(await importOriginal()),
  readSharedArtifactFolder: api.folder,
  readSharedFolderArtifact: api.artifact
}))
vi.mock('@/lib/auth', () => ({ isAuthConfigured: () => true, getUser: async () => null, resetSession: vi.fn() }))
vi.mock('@/lib/flow-state', () => ({ writeFlowState: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/artifact-download', () => ({
  sharedFileUrl: vi.fn(),
  sharedFolderFileUrl: (token: string, artifactId: string, revision?: number) => (path: string) =>
    bytes.url(token, artifactId, path, revision),
  fetchArtifactFile: bytes.fetch,
  downloadArtifactFiles: vi.fn()
}))
vi.mock('next/dynamic', async () => {
  const { default: MarkdownView } = await import('@/components/console/MarkdownView')
  return { default: () => MarkdownView }
})

import { ApiError } from '@/lib/api'
import { SharedFolderPage } from './SharedFolderPage'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ROOT = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const NESTED = '1c7e2e66-6a54-4d9f-8b62-000000000002'
const ART = '2d8f3f77-7b65-4e0a-9c73-000000000003'

function page(over: Partial<SharedArtifactFolderDto> = {}): SharedArtifactFolderDto {
  return {
    root: { id: ROOT, name: 'Launch' },
    folder: { id: ROOT, name: 'Launch' },
    path: [{ id: ROOT, name: 'Launch' }],
    organization: { name: 'Example Org' },
    sharedAt: '2026-11-20T10:00:00.000Z',
    folders: [{ id: NESTED, name: 'Week 1', updatedAt: '2026-11-20T10:00:00.000Z' }],
    artifacts: [
      {
        id: ART,
        title: 'Plan',
        kind: 'document',
        updatedAt: '2026-11-21T10:00:00.000Z',
        revision: { number: 2, entry: 'plan.txt', entryMediaType: 'text/plain' }
      }
    ],
    nextCursor: null,
    ...over
  }
}

function artifact(): SharedFolderArtifactDto {
  const files = [{ path: 'plan.txt', mediaType: 'text/plain', sha256: '0'.repeat(64), bytes: 12 }]
  return {
    artifactId: ART,
    title: 'Plan',
    kind: 'latest',
    audience: 'public',
    organization: { name: 'Example Org' },
    sharedAt: '2026-11-20T10:00:00.000Z',
    notes: false,
    folder: { id: NESTED, name: 'Week 1' },
    revision: {
      number: 2,
      entry: 'plan.txt',
      entryMediaType: 'text/plain',
      fileCount: 1,
      totalBytes: 12,
      createdAt: '2026-11-19T10:00:00.000Z',
      manifest: { entry: 'plan.txt', files }
    }
  }
}

let container: HTMLDivElement
let root: Root

async function settle() {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

async function render(search = '') {
  window.history.replaceState(null, '', `/share/folders/tok${search}`)
  await act(async () => root.render(<SharedFolderPage token="tok" />))
  await settle()
}

async function click(el: Element | null | undefined) {
  await act(async () => {
    ;(el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
  })
  await settle()
}

const state = () => container.querySelector('[data-share-state]')?.getAttribute('data-share-state')

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'content.example.test' }
  api.folder.mockReset()
  api.artifact.mockReset()
  bytes.url.mockReset().mockResolvedValue({ url: 'https://store.example.test/signed' })
  bytes.fetch
    .mockReset()
    .mockImplementation(
      async (fileUrl: (path: string) => Promise<unknown>, file: { path: string; mediaType: string }) => {
        await fileUrl(file.path)
        return new Blob(['step one'], { type: file.mediaType })
      }
    )
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete window.__AC_ENV
})

describe('a public folder’s page', () => {
  it('lists its folders then its artifacts under the user-generated-content banner, with no Fork', async () => {
    api.folder.mockResolvedValue(page())
    await render()
    expect(api.folder).toHaveBeenCalledWith('tok', {})
    expect(state()).toBe('ready')
    expect(container.querySelector('[data-share-ugc-banner]')!.textContent).toContain('Shared by Example Org.')
    expect(container.querySelector('h1')!.textContent).toBe('Launch')
    const rows = [...container.querySelectorAll('[data-share-folder-row], [data-share-artifact-row]')]
    expect(rows.map((row) => row.textContent)).toEqual(['Week 1', 'Plan'])
    expect(container.querySelector(`[data-share-folder-row="${NESTED}"]`)!.closest('a')!.getAttribute('href')).toBe(
      `/share/folders/tok?folder=${NESTED}`
    )
    expect(container.querySelector(`[data-share-artifact-row="${ART}"]`)!.closest('a')!.getAttribute('href')).toBe(
      `/share/folders/tok?artifact=${ART}`
    )
    expect(container.textContent).not.toMatch(/fork/i)
  })

  it('opens a folder in it with its path, and an artifact in the share page’s viewer read by the folder’s token', async () => {
    api.folder.mockResolvedValueOnce(page()).mockResolvedValueOnce(
      page({
        folder: { id: NESTED, name: 'Week 1' },
        path: [
          { id: ROOT, name: 'Launch' },
          { id: NESTED, name: 'Week 1' }
        ],
        folders: []
      })
    )
    api.artifact.mockResolvedValue(artifact())
    await render()
    await click(container.querySelector(`[data-share-folder-row="${NESTED}"]`))
    expect(api.folder).toHaveBeenLastCalledWith('tok', { folderId: NESTED })
    expect(window.location.search).toBe(`?folder=${NESTED}`)
    const crumbs = container.querySelector('nav')!
    expect(crumbs.textContent).toBe('Launch')
    expect(crumbs.querySelector('a')!.getAttribute('href')).toBe('/share/folders/tok')

    await click(container.querySelector(`[data-share-artifact-row="${ART}"]`))
    expect(api.artifact).toHaveBeenCalledWith('tok', ART)
    expect(window.location.search).toBe(`?folder=${NESTED}&artifact=${ART}`)
    expect(container.querySelector('h1')!.textContent).toBe('Plan')
    expect(container.textContent).toContain('step one')
    expect(bytes.url).toHaveBeenCalledWith('tok', ART, 'plan.txt', 2)
    expect(container.querySelector('[data-share-back]')!.textContent).toBe('Back to Week 1')
    expect(container.textContent).not.toMatch(/fork/i)
  })

  it('loads the rest of a long folder on request', async () => {
    api.folder
      .mockResolvedValueOnce(page({ nextCursor: 'next' }))
      .mockResolvedValueOnce(
        page({ folders: [], artifacts: [{ ...page().artifacts[0]!, id: NESTED, title: 'Older' }] })
      )
    await render()
    await click([...container.querySelectorAll('button')].find((el) => el.textContent === 'Load more'))
    expect(api.folder).toHaveBeenLastCalledWith('tok', { cursor: 'next' })
    expect([...container.querySelectorAll('[data-share-artifact-row]')].map((row) => row.textContent)).toEqual([
      'Plan',
      'Older'
    ])
  })

  it('says the link was turned off, and that an unknown one does not work', async () => {
    api.folder.mockRejectedValue(new ApiError('gone', 410, 'ARTIFACT_SHARE_REVOKED'))
    await render()
    expect(state()).toBe('revoked')
    act(() => root.unmount())
    root = createRoot(container)
    api.folder.mockRejectedValue(new ApiError('missing', 404, 'ARTIFACT_SHARE_NOT_FOUND'))
    await render()
    expect(state()).toBe('notFound')
  })

  it('shows an empty folder as such', async () => {
    api.folder.mockResolvedValue(page({ folders: [], artifacts: [] }))
    await render()
    expect(container.querySelector('[data-share-folder-empty]')!.textContent).toBe('This folder is empty.')
  })
})
