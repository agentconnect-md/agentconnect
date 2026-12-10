// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactDto, ArtifactFolderDto, ArtifactShareDto, ArtifactSharing } from '@/lib/artifact'

const api = vi.hoisted(() => ({ revision: vi.fn(), folder: vi.fn(), shares: vi.fn() }))

vi.mock(import('@/lib/api'), async (importOriginal) => ({
  ...(await importOriginal()),
  getArtifactRevision: api.revision,
  getArtifactFolder: api.folder,
  listArtifactShares: api.shares
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1', name: 'Acme' }, orgPath: (path: string) => `/acme${path}` })
}))

import { ArtifactViewer } from './ArtifactViewer'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const FOLDER = '5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f'
const sharing = (over: Partial<ArtifactSharing> = {}): ArtifactSharing => ({
  owner: null,
  generalAccess: { tier: 'restricted', role: 'viewer', listed: false },
  editorsCanShare: false,
  conversation: null,
  entries: [],
  ...over
})
const artifact = (over: Partial<ArtifactDto> = {}): ArtifactDto =>
  ({
    id: ID,
    title: 'Q3 dashboard',
    // The pre-sharing field still says private; the info line must not read it.
    audience: { visibility: 'private', externalProvider: null, editorsAgentId: null },
    sharing: sharing(),
    folder: null,
    forkedFrom: null,
    latestRevision: 1,
    notes: false,
    permissions: { restore: false },
    revisions: [
      {
        number: 1,
        entry: 'index.html',
        entryMediaType: 'text/html',
        fileCount: 1,
        totalBytes: 10,
        producedBy: { agentId: 'agent-1', name: 'Ops bot' },
        producedInSessionId: 'session-1',
        createdAt: '2026-12-01T10:00:00.000Z'
      }
    ],
    ...over
  }) as unknown as ArtifactDto
const publicLatest = {
  id: 'share-1',
  artifactId: ID,
  kind: 'latest',
  revision: null,
  audience: 'public',
  live: true,
  legacy: false
} as ArtifactShareDto

let container: HTMLDivElement
let root: Root

async function render(value: ArtifactDto) {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ArtifactViewer artifact={value} revision={1} onRevision={() => {}} variant="dock" />
      </SWRConfig>
    )
  })
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}
const access = () => container.querySelector('[data-artifact-access]')?.textContent

beforeEach(() => {
  api.revision.mockReset().mockReturnValue(new Promise(() => {}))
  api.folder.mockReset()
  api.shares.mockReset().mockResolvedValue([publicLatest])
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
})

describe('the info line names who can open it from general access (artifacts.md §6.2, §11.3)', () => {
  it('says Anyone with the link once, with no separate link beside it', async () => {
    await render(artifact({ sharing: sharing({ generalAccess: { tier: 'link', role: 'viewer', listed: false } }) }))
    expect(access()).toBe('Anyone with the link')
    expect(container.querySelector('[data-artifact-links]')).toBeNull()
    expect(container.textContent).not.toContain('Private')
    expect(container.textContent).not.toContain('Latest link')
    expect(api.shares).not.toHaveBeenCalled()
  })

  it('uses the Share dialog’s name for each other tier', async () => {
    await render(artifact())
    expect(access()).toBe('Restricted')
    await render(
      artifact({
        sharing: sharing({
          generalAccess: { tier: 'conversation', role: 'viewer', listed: false },
          conversation: { provider: 'slack', scopeId: 'C1' }
        })
      })
    )
    expect(access()).toBe('Anyone in the Slack conversation')
    await render(
      artifact({ sharing: sharing({ generalAccess: { tier: 'organization', role: 'editor', listed: true } }) })
    )
    expect(access()).toBe('Everyone in Acme')
  })

  it('uses the effective value and respects a Private override without recomputing ancestor tiers', async () => {
    api.folder.mockResolvedValue({
      id: FOLDER,
      name: 'Launch',
      path: [],
      sharing: sharing({ generalAccess: { tier: 'organization', role: 'viewer', listed: true } })
    } as unknown as ArtifactFolderDto)
    await render(artifact({ folder: { id: FOLDER, name: 'Launch' } }))
    expect(access()).toBe('Restricted')
    await render(
      artifact({
        folder: { id: FOLDER, name: 'Launch' },
        sharing: sharing({
          generalAccess: { tier: 'organization', role: 'viewer', listed: true, inherited: true, sourceFolderId: FOLDER }
        })
      })
    )
    expect(access()).toBe('Everyone in Acme')
    expect(api.folder).not.toHaveBeenCalled()
  })
})
