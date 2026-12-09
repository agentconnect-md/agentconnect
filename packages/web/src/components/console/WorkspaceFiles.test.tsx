// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mobile = vi.hoisted(() => ({ value: false }))
const workspace = vi.hoisted(() => ({
  exists: true,
  entries: [] as Array<{
    name: string
    type: 'file' | 'dir'
    size: number | null
    mtime: string | null
  }>,
  listings: {} as Record<
    string,
    Array<{
      name: string
      type: 'file' | 'dir'
      size: number | null
      mtime: string | null
    }>
  >,
  file: {
    path: 'README.md',
    exists: true,
    size: 17,
    mtime: '2026-07-25T09:00:00.000Z',
    encoding: 'utf8' as const,
    content: '# Workspace\n',
    offset: 0,
    nextOffset: 17,
    truncated: false
  }
}))

vi.mock('next/dynamic', () => ({ default: () => () => null }))
vi.mock('@/lib/api', () => ({
  ApiError: class ApiError extends Error {},
  createWorkspaceDir: vi.fn((_agentId: string, path: string) => Promise.resolve({ path })),
  deleteWorkspaceFile: vi.fn(),
  fetchWorkspaceFile: vi.fn(() => Promise.resolve(workspace.file)),
  fetchWorkspaceFileFull: vi.fn(() => Promise.resolve(workspace.file)),
  fetchWorkspaceFiles: vi.fn((_agentId: string, opts: { path: string }) =>
    Promise.resolve({
      entries: opts.path ? (workspace.listings[opts.path] ?? []) : workspace.entries,
      exists: workspace.exists,
      nextCursor: null
    })
  ),
  fetchWorkspaceGitStatus: vi.fn(() => Promise.resolve({ isRepo: false })),
  repoAuthMaterialize: (row: { materialize?: string }) => row.materialize ?? 'always',
  wakeAgent: vi.fn(() => Promise.resolve({ state: 'starting' })),
  writeWorkspaceFile: vi.fn(),
  workspaceGitPull: vi.fn()
}))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => mobile.value }))

import { WorkspaceFiles, workspaceReadModelKey } from './WorkspaceFiles'
import {
  ApiError,
  createWorkspaceDir,
  deleteWorkspaceFile,
  fetchWorkspaceFiles,
  fetchWorkspaceGitStatus,
  wakeAgent,
  writeWorkspaceFile
} from '@/lib/api'
import { SESSION_SANDBOX_REMOVED_NOTICE } from './workspace-tree'
import type { Agent } from '@/lib/data'

let container: HTMLDivElement | undefined
let root: ReturnType<typeof createRoot> | undefined

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

async function renderWorkspace({ canCreateFolder = false }: { canCreateFolder?: boolean } = {}) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <WorkspaceFiles
        agentId="agent-a"
        workdir="/workspace"
        canEdit
        canCreateFolder={canCreateFolder}
        renderHeader={() => null}
      />
    )
    await Promise.resolve()
  })
}

async function rerenderWorkspace() {
  await act(async () => {
    root?.render(<WorkspaceFiles agentId="agent-a" workdir="/workspace" canEdit renderHeader={() => null} />)
  })
}

async function clickButton(label: string) {
  const button = Array.from(container?.querySelectorAll('button') ?? []).find(
    (candidate) => candidate.textContent?.trim() === label
  )
  expect(button, `${label} button`).toBeDefined()
  await act(async () => button?.click())
}

async function changeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  container?.remove()
  container = undefined
  root = undefined
  mobile.value = false
  workspace.exists = true
  workspace.entries = []
  workspace.listings = {}
  vi.mocked(deleteWorkspaceFile).mockClear()
  vi.mocked(createWorkspaceDir).mockClear()
  vi.mocked(fetchWorkspaceFiles).mockClear()
  vi.mocked(fetchWorkspaceGitStatus).mockClear()
  vi.mocked(wakeAgent).mockClear()
  vi.mocked(fetchWorkspaceGitStatus).mockImplementation(() =>
    Promise.resolve({
      isRepo: false,
      clean: true,
      repo: null,
      agentDir: null,
      branch: null,
      tracking: null,
      ahead: null,
      behind: null,
      files: [],
      truncated: false,
      lastCommit: null,
      lastFetchAt: null
    })
  )
  vi.mocked(writeWorkspaceFile).mockClear()
})

it('uses configured edit access even before runtime Git status loads', () => {
  const html = renderToStaticMarkup(
    <WorkspaceFiles agentId="agent-a" workdir="/workspace" canEdit renderHeader={() => null} />
  )
  expect(html).toContain('Add file')
})

it('places the checkout selector in the file browser header', () => {
  const html = renderToStaticMarkup(
    <WorkspaceFiles
      agentId="agent-a"
      workdir="/workspace"
      canEdit={false}
      renderWorkspacePicker={() => <span data-testid="workspace-picker">Checkout</span>}
      renderHeader={() => <div data-testid="source-card">Source</div>}
    />
  )
  const host = document.createElement('div')
  host.innerHTML = html
  const picker = host.querySelector('[data-testid="workspace-picker"]')

  expect(picker?.closest('.cardhead')).not.toBeNull()
  expect(picker?.closest('.card')?.querySelector('[data-testid="source-card"]')).toBeNull()
  expect(picker?.parentElement?.className).toContain('w-1/4')
})

it('uses the primary checkout live branch while browsing a worktree', async () => {
  vi.mocked(fetchWorkspaceGitStatus).mockImplementation((_agentId, sessionId) =>
    Promise.resolve({
      isRepo: true,
      clean: true,
      repo: 'https://github.com/acme/infra.git',
      agentDir: '/',
      branch: sessionId ? 'worktree-branch' : 'primary-live-branch',
      tracking: null,
      ahead: 0,
      behind: 0,
      files: [],
      truncated: false,
      lastCommit: null,
      lastFetchAt: null
    })
  )
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <WorkspaceFiles
        agentId="agent-a"
        sessionId="session-a"
        workdir="/workspace"
        canEdit={false}
        renderWorkspacePicker={(branch) => <span data-testid="primary-branch">{branch}</span>}
        renderHeader={() => null}
      />
    )
    await Promise.resolve()
  })

  expect(container.querySelector('[data-testid="primary-branch"]')?.textContent).toBe('primary-live-branch')
  expect(fetchWorkspaceGitStatus).toHaveBeenCalledWith('agent-a', 'session-a', undefined)
  expect(fetchWorkspaceGitStatus).toHaveBeenCalledWith('agent-a', undefined, undefined)
})

// The workspace editor lives in the card this browser renders, so a replacement
// has to remount the instance — otherwise the previous tree/preview/git state
// survives underneath a refreshed source card (and GitHub → scratch turns the
// stale GitHub preview editable).
describe('workspaceReadModelKey', () => {
  const github = {
    id: 'agent-a',
    workdir: '/ws/agent-a',
    workspace: { mode: 'git', provider: 'github', repo: 'acme/infra', branch: 'main', agentDir: '/' }
  } as unknown as Pick<Agent, 'id' | 'workspace' | 'workdir'>

  const keyOf = (over: Record<string, unknown> = {}, workspaceOver: Record<string, unknown> = {}) =>
    workspaceReadModelKey({
      ...github,
      ...over,
      workspace: { ...github.workspace, ...workspaceOver }
    } as Pick<Agent, 'id' | 'workspace' | 'workdir'>)

  it('is stable while the workspace identity is unchanged', () => {
    expect(keyOf()).toBe(workspaceReadModelKey(github))
  })

  it.each([
    ['repository', { repo: 'acme/web' }],
    ['branch', { branch: 'next' }],
    ['working subdirectory', { agentDir: '/services/api' }],
    ['mode', { mode: 'scratch' }]
  ])('changes when the %s changes', (_label, workspaceOver) => {
    expect(keyOf({}, workspaceOver)).not.toBe(workspaceReadModelKey(github))
  })

  it('changes when the daemon-local working directory moves', () => {
    expect(keyOf({ workdir: '/ws/agent-a-2' })).not.toBe(workspaceReadModelKey(github))
  })

  it('separates two agents that share a workspace definition', () => {
    expect(keyOf({ id: 'agent-b' })).not.toBe(workspaceReadModelKey(github))
  })

  it('separates the primary checkout from a session worktree', () => {
    expect(workspaceReadModelKey(github, 'session-a')).not.toBe(workspaceReadModelKey(github))
  })

  it('separates the workspace from an additional repository, and two of those from each other', () => {
    expect(workspaceReadModelKey(github, undefined, 'acme/infra')).not.toBe(workspaceReadModelKey(github))
    expect(workspaceReadModelKey(github, undefined, 'acme/infra')).not.toBe(
      workspaceReadModelKey(github, undefined, 'example-co/shared-library')
    )
  })

  // A GitLab checkout is named by the credential plus its rename-stable numeric id, so
  // switching project — or converting scratch → GitLab — never reuses the previous tree.
  describe('gitlab workspaces', () => {
    const gitlabAt = (over: Record<string, unknown>) =>
      workspaceReadModelKey({
        id: 'agent-a',
        workdir: '/ws/agent-a',
        workspace: {
          mode: 'git',
          provider: 'gitlab',
          repoId: '4210',
          repo: 'acme/platform',
          branch: 'main',
          agentDir: '/',
          ...over
        }
      } as unknown as Pick<Agent, 'id' | 'workspace' | 'workdir'>)

    it('separates two projects, and a project from scratch', () => {
      expect(gitlabAt({ repoId: '4211', repo: 'acme/runtime' })).not.toBe(gitlabAt({}))
      expect(gitlabAt({})).not.toBe(
        workspaceReadModelKey({
          id: 'agent-a',
          workdir: '/ws/agent-a',
          workspace: { mode: 'scratch' }
        } as unknown as Pick<Agent, 'id' | 'workspace' | 'workdir'>)
      )
    })

    it('separates a renamed project from a genuinely different one', () => {
      // The path moved but the project did not: same checkout, so the same key.
      expect(gitlabAt({ repo: 'acme-group/platform' })).toBe(gitlabAt({}))
      expect(gitlabAt({ repoId: '99' })).not.toBe(gitlabAt({}))
    })

    it.each([
      ['branch', { branch: 'next' }],
      ['working subdirectory', { agentDir: '/services/api' }]
    ])('changes when the %s changes', (_label, over) => {
      expect(gitlabAt(over)).not.toBe(gitlabAt({}))
    })

    it('never collides with a GitHub workspace of the same path', () => {
      expect(gitlabAt({ repo: 'acme/infra', repoId: 'acme/infra' })).not.toBe(workspaceReadModelKey(github))
    })
  })
})

const REPO_GRANTS = [
  {
    id: 'g-1',
    repoFullName: 'acme/infra',
    access: 'write' as const,
    createdBy: null,
    createdAt: '2026-08-01T00:00:00.000Z'
  }
]

async function renderRepoScoped(props: Record<string, unknown> = {}) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <WorkspaceFiles
        agentId="agent-a"
        workdir="/workspace"
        canEdit={false}
        repoOptions={REPO_GRANTS}
        primaryRepoLabel="acme/primary-service"
        onRepoChange={(props.onRepoChange as (repo: string | null) => void) ?? (() => undefined)}
        renderHeader={() => null}
        {...props}
      />
    )
    await Promise.resolve()
  })
}

it('offers the workspace and every authorized repository from the browser root', async () => {
  await renderRepoScoped()
  const trigger = container?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
  expect(trigger?.textContent).toContain('acme/primary-service')
  await act(async () => trigger?.click())

  // The menu is body-portaled out of the breadcrumb's clipped overflow.
  expect(Array.from(document.body.querySelectorAll('[data-repo-choice]')).map((n) => n.textContent)).toEqual([
    'acme/primary-serviceworkspace',
    'acme/infra'
  ])
})

it('keeps the plain root label when the agent has nothing else to browse', async () => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <WorkspaceFiles
        agentId="agent-a"
        workdir="/workspace"
        canEdit={false}
        repoOptions={[]}
        renderHeader={() => null}
      />
    )
    await Promise.resolve()
  })
  expect(container?.querySelector('button[aria-haspopup="menu"]')).toBeNull()
  expect(container?.querySelector('nav[aria-label="Workspace path"]')?.textContent).toContain('workspace')
})

it('reports the picked repository so the caller can put it in the URL', async () => {
  const onRepoChange = vi.fn()
  await renderRepoScoped({ onRepoChange })
  await act(async () => container?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.click())
  const infra = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-repo-choice]'))[1]
  await act(async () => infra?.click())
  expect(onRepoChange).toHaveBeenCalledWith('acme/infra')
})

it('scopes file and git reads to the selected repository, and keeps edits off it', async () => {
  await renderRepoScoped({ repo: 'acme/infra', canEdit: true })

  expect(fetchWorkspaceFiles).toHaveBeenCalledWith('agent-a', { path: '', repo: 'acme/infra' })
  expect(fetchWorkspaceGitStatus).toHaveBeenCalledWith('agent-a', undefined, 'acme/infra')
  // A secondary root is a repository checkout, so the scratch-only editor stays away from it.
  expect(container?.textContent).not.toContain('Add file')
})

it('names a scratch workspace as one in the root menu', async () => {
  await renderRepoScoped({ primaryRepoLabel: undefined })
  await act(async () => container?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.click())
  expect(Array.from(document.body.querySelectorAll('[data-repo-choice]'))[0]?.textContent).toBe(
    'Scratch workspaceworkspace'
  )
})

it('keeps the repository control visible on mobile, where a plain root label collapses', async () => {
  mobile.value = true
  await renderRepoScoped({ repo: 'acme/infra' })
  const nav = container?.querySelector('nav[aria-label="Workspace path"]')
  const trigger = nav?.querySelector('button[aria-haspopup="menu"]')
  expect(trigger).not.toBeNull()
  for (let node = trigger?.parentElement; node && node !== nav; node = node.parentElement) {
    expect(node.className).not.toContain('max-desktop:hidden')
  }
})

it('points the view-on-remote action at the selected repository', async () => {
  const headers: Array<{ repoUrl?: string | null }> = []
  await renderRepoScoped({
    repo: 'acme/infra',
    renderHeader: (header: { repoUrl?: string | null }) => {
      headers.push(header)
      return null
    }
  })
  expect(headers.at(-1)?.repoUrl).toBe('https://github.com/acme/infra')
})

it('labels the checkout picker with the SELECTED root’s branch, not the workspace’s', async () => {
  vi.mocked(fetchWorkspaceGitStatus).mockImplementation((_agentId, _sessionId, repo) =>
    Promise.resolve({
      isRepo: true,
      clean: true,
      repo: repo ?? 'https://github.com/acme/primary-service.git',
      agentDir: null,
      branch: repo ? 'trunk' : 'main',
      tracking: null,
      ahead: 0,
      behind: 0,
      files: [],
      truncated: false,
      lastCommit: null,
      lastFetchAt: null
    })
  )
  await renderRepoScoped({
    repo: 'acme/infra',
    renderWorkspacePicker: (branch: string | null) => <span data-testid="base-branch">{branch}</span>
  })
  // The worktree picker chooses a worktree OF the selected root, so its non-worktree entry is that
  // root's checkout — labelling it with the workspace's branch would name a branch it is not on.
  expect(container?.querySelector('[data-testid="base-branch"]')?.textContent).toBe('trunk')
})

it('explains an authorized repository the agent has not checked out yet', async () => {
  workspace.exists = false
  await renderRepoScoped({ repo: 'acme/infra' })

  expect(container?.textContent).toContain('Not checked out yet')
  expect(container?.textContent).toContain('will be cloned on the agent’s next session')
  expect(container?.textContent).not.toContain('The workspace has no files yet')
})

it('says an on-demand repository is the agent’s to clone, not the next session’s', async () => {
  workspace.exists = false
  await renderRepoScoped({
    repo: 'acme/infra',
    repoOptions: REPO_GRANTS.map((grant) =>
      grant.repoFullName === 'acme/infra' ? { ...grant, materialize: 'on-demand' } : grant
    )
  })

  expect(container?.textContent).toContain('The agent clones this repository when a session needs it')
  expect(container?.textContent).not.toContain('will be cloned on the agent’s next session')
})

it('scopes file and git reads to the selected session worktree', async () => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <WorkspaceFiles
        agentId="agent-a"
        sessionId="session-a"
        workdir="/workspace"
        canEdit={false}
        renderHeader={() => null}
      />
    )
    await Promise.resolve()
  })

  expect(fetchWorkspaceFiles).toHaveBeenCalledWith('agent-a', { path: '', sessionId: 'session-a' })
  expect(fetchWorkspaceGitStatus).toHaveBeenCalledWith('agent-a', 'session-a', undefined)
  expect(container?.textContent).not.toContain('Add file')
})

it('explains a selected session that has no checkout, without inventing why', async () => {
  workspace.exists = false
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <WorkspaceFiles
        agentId="agent-a"
        sessionId="session-a"
        workdir="/workspace"
        canEdit={false}
        renderHeader={() => null}
      />
    )
    await Promise.resolve()
  })

  expect(container.textContent).toContain('No checkout for this session')
  expect(container.textContent).toContain('may not have one of its own')
  expect(container.textContent).not.toContain('The workspace has no files yet')
})

it("wakes a pool agent's selected session on its own, and says its removed sandbox in one line with no Start", async () => {
  const removed = { status: 404, code: 'WORKSPACE_SANDBOX_REMOVED' }
  vi.mocked(fetchWorkspaceFiles).mockImplementationOnce(() =>
    Promise.reject(Object.assign(new ApiError('HTTP 404', removed.status, removed.code), removed))
  )
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <WorkspaceFiles
        agentId="agent-a"
        sessionId="session-a"
        workdir="/workspace"
        canEdit={false}
        sandboxed
        renderHeader={() => null}
      />
    )
    await Promise.resolve()
  })

  // A pool agent's tab presses on open, and the press names the session's own sandbox, never the agent's.
  expect(wakeAgent).toHaveBeenCalledExactlyOnceWith('agent-a', 'session-a')
  expect(container.textContent).toContain(SESSION_SANDBOX_REMOVED_NOTICE)
  expect(container.textContent).not.toContain('Start')
})

it('speaks about the SESSION, not the agent, when a session scope selects an additional repository', async () => {
  // Both selectors ride the same read, and the repository sentence is the AGENT's: told to a reader
  // looking at one finished session's worktree it promises a checkout no later session will produce.
  workspace.exists = false
  await renderRepoScoped({ repo: 'acme/infra', sessionId: 'session-a' })

  // Named, because with a root selected the missing worktree is THAT root's.
  expect(container?.textContent).toContain('No checkout of acme/infra for this session')
  expect(container?.textContent).not.toContain('materialized on the agent’s next session')
})

it('keeps an inline new-file draft across the desktop-to-mobile breakpoint', async () => {
  await renderWorkspace()
  await clickButton('Add file')

  const path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  const content = container?.querySelector<HTMLTextAreaElement>('textarea[aria-label="New file content"]')
  expect(path).not.toBeNull()
  expect(content).not.toBeNull()
  await changeValue(path!, 'notes.md')
  await changeValue(content!, 'unsaved draft')

  mobile.value = true
  await rerenderWorkspace()

  const editor = container?.querySelector('form[aria-label="New file"]')
  const mobilePath = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  const mobileContent = container?.querySelector<HTMLTextAreaElement>('textarea[aria-label="New file content"]')
  expect(editor?.closest('.card')).not.toBeNull()
  expect(mobilePath?.value).toBe('notes.md')
  expect(mobileContent?.value).toBe('unsaved draft')
  expect(container?.querySelector('[role="dialog"]')).toBeNull()
  expect(container?.querySelector('.scrim')).toBeNull()
})

it('creates from the current breadcrumb without repeating path labels in the editor', async () => {
  workspace.entries = [
    {
      name: 'docs',
      type: 'dir',
      size: null,
      mtime: null
    }
  ]
  workspace.listings.docs = [
    {
      name: 'README.md',
      type: 'file',
      size: workspace.file.size,
      mtime: workspace.file.mtime
    }
  ]
  vi.mocked(writeWorkspaceFile).mockClear()
  await renderWorkspace()
  await clickButton('docs')
  await act(async () => Promise.resolve())
  await clickButton('README.md')
  await clickButton('Add file')

  const breadcrumb = container?.querySelector<HTMLElement>('nav[aria-label="Workspace path"]')
  const path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  const content = container?.querySelector<HTMLTextAreaElement>('textarea[aria-label="New file content"]')
  expect(breadcrumb?.textContent).toContain('workspace')
  expect(breadcrumb?.textContent).toContain('docs')
  expect(path?.closest('nav')).toBe(breadcrumb)
  expect(breadcrumb?.closest('.cardhead')?.textContent).toContain('Cancel')
  expect(breadcrumb?.closest('.cardhead')?.textContent).toContain('Save changes')
  expect(breadcrumb?.closest('.cardhead')?.textContent).not.toContain('Create file')
  expect(container?.textContent).not.toContain('Scratch workspace')
  expect(container?.textContent).not.toContain('Workspace-relative path')

  await changeValue(path!, 'notes.md')
  await changeValue(content!, 'draft')
  await clickButton('Save changes')
  expect(writeWorkspaceFile).toHaveBeenCalledWith('agent-a', 'docs/notes.md', { content: 'draft' })
})

it('turns slash-separated new-file directories into breadcrumb segments', async () => {
  await renderWorkspace()
  await clickButton('Add file')

  let path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  const content = container?.querySelector<HTMLTextAreaElement>('textarea[aria-label="New file content"]')
  await changeValue(path!, 'guides/setup/')

  const breadcrumb = container?.querySelector<HTMLElement>('nav[aria-label="Workspace path"]')
  path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  expect(breadcrumb?.textContent).toContain('guides')
  expect(breadcrumb?.textContent).toContain('setup')
  expect(path?.value).toBe('')

  await changeValue(path!, 'README.md')
  await changeValue(content!, '# Setup')
  await clickButton('Save changes')
  expect(writeWorkspaceFile).toHaveBeenCalledWith('agent-a', 'guides/setup/README.md', { content: '# Setup' })
})

it('loads and expands the directories a new-file path names', async () => {
  workspace.entries = [{ name: 'guides', type: 'dir', size: null, mtime: null }]
  workspace.listings = {
    guides: [{ name: 'setup', type: 'dir', size: null, mtime: null }],
    'guides/setup': [{ name: 'intro.md', type: 'file', size: 4, mtime: null }]
  }
  await renderWorkspace()
  await clickButton('Add file')

  const path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  await changeValue(path!, 'guides/setup/')
  await act(async () => Promise.resolve())

  // Each typed segment is fetched and left open, so the tree behind the draft shows where the file is about to land.
  const requested = vi.mocked(fetchWorkspaceFiles).mock.calls.map((call) => call[1].path)
  expect(requested).toContain('guides')
  expect(requested).toContain('guides/setup')
  expect(container?.textContent).toContain('intro.md')
})

it('creates a file inside an empty folder from its tree row', async () => {
  workspace.entries = [{ name: 'reference', type: 'dir', size: null, mtime: null }]
  workspace.listings = { reference: [] }
  await renderWorkspace()

  const add = container?.querySelector<HTMLButtonElement>('button[aria-label="Add file in reference"]')
  expect(add).not.toBeNull()
  await act(async () => add?.click())
  await act(async () => Promise.resolve())

  expect(vi.mocked(fetchWorkspaceFiles).mock.calls.map((call) => call[1].path)).toContain('reference')
  const breadcrumb = container?.querySelector<HTMLElement>('nav[aria-label="Workspace path"]')
  expect(breadcrumb?.textContent).toContain('reference')
  const path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  const content = container?.querySelector<HTMLTextAreaElement>('textarea[aria-label="New file content"]')
  await changeValue(path!, 'notes.md')
  await changeValue(content!, 'draft')
  await clickButton('Save changes')
  expect(writeWorkspaceFile).toHaveBeenCalledWith('agent-a', 'reference/notes.md', { content: 'draft' })
})

it('navigates to an ancestor directory from the breadcrumb and creates there', async () => {
  workspace.entries = [{ name: 'docs', type: 'dir', size: null, mtime: null }]
  workspace.listings = {
    docs: [{ name: 'guides', type: 'dir', size: null, mtime: null }],
    'docs/guides': [{ name: 'README.md', type: 'file', size: workspace.file.size, mtime: workspace.file.mtime }]
  }
  await renderWorkspace()
  await clickButton('docs')
  await act(async () => Promise.resolve())
  await clickButton('guides')
  await act(async () => Promise.resolve())
  await clickButton('README.md')

  const nav = () => container!.querySelector<HTMLElement>('nav[aria-label="Workspace path"]')!
  const crumb = (label: string) =>
    Array.from(nav().querySelectorAll('button')).find((button) => button.textContent?.trim() === label)
  // The open file is the current segment; only its ancestors navigate.
  expect(crumb('README.md')).toBeUndefined()
  await act(async () => crumb('docs')?.click())

  expect(nav().textContent).toContain('docs')
  expect(nav().textContent).not.toContain('README.md')
  expect(crumb('docs')).toBeUndefined()
  expect(container?.textContent).toContain('Select a file to preview.')

  await clickButton('Add file')
  const path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  await changeValue(path!, 'notes.md')
  await clickButton('Save changes')
  expect(writeWorkspaceFile).toHaveBeenCalledWith('agent-a', 'docs/notes.md', { content: '' })
})

it('moves the breadcrumb to a clicked folder and keeps the tree highlight in sync with it', async () => {
  workspace.entries = [{ name: 'docs', type: 'dir', size: null, mtime: null }]
  workspace.listings = {
    docs: [{ name: 'guides', type: 'dir', size: null, mtime: null }],
    'docs/guides': [{ name: 'README.md', type: 'file', size: workspace.file.size, mtime: workspace.file.mtime }]
  }
  await renderWorkspace()
  const nav = () => container!.querySelector<HTMLElement>('nav[aria-label="Workspace path"]')!
  const highlighted = () =>
    Array.from(container!.querySelectorAll('[data-file-browser-pane="tree"] [aria-current="page"]')).map((row) =>
      row.textContent?.trim()
    )

  await clickButton('docs')
  await act(async () => Promise.resolve())
  expect(nav().textContent).toContain('docs')
  expect(highlighted()).toEqual(['docs'])

  await clickButton('guides')
  await act(async () => Promise.resolve())
  expect(nav().textContent).toContain('guides')
  expect(highlighted()).toEqual(['guides'])

  await clickButton('README.md')
  expect(highlighted()).toEqual(['README.md'])

  // Navigating from the breadcrumb moves the tree highlight back to that folder.
  const crumb = Array.from(nav().querySelectorAll('button')).find((button) => button.textContent?.trim() === 'docs')
  await act(async () => crumb?.click())
  expect(highlighted()).toEqual(['docs'])

  await clickButton('Add file')
  const path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  await changeValue(path!, 'guides/')
  expect(highlighted()).toEqual(['guides'])
})

it('creates an empty folder from the header and lands in it, ready for its first file', async () => {
  workspace.entries = [{ name: 'README.md', type: 'file', size: workspace.file.size, mtime: workspace.file.mtime }]
  workspace.listings = { drafts: [] }
  await renderWorkspace({ canCreateFolder: true })
  await clickButton('New folder')

  const name = container?.querySelector<HTMLInputElement>('input[aria-label="New folder path"]')
  expect(name?.placeholder).toBe('Name your folder…')
  await changeValue(name!, 'drafts')
  await act(async () => {
    name!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await act(async () => Promise.resolve())

  expect(createWorkspaceDir).toHaveBeenCalledWith('agent-a', 'drafts')
  const nav = container!.querySelector<HTMLElement>('nav[aria-label="Workspace path"]')!
  expect(nav.textContent).toContain('drafts')
  expect(container?.querySelector('input[aria-label="New folder path"]')).toBeNull()

  await clickButton('Add file')
  const path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  await changeValue(path!, 'notes.md')
  await clickButton('Save changes')
  expect(writeWorkspaceFile).toHaveBeenCalledWith('agent-a', 'drafts/notes.md', { content: '' })
})

it('creates a nested folder from a tree row and keeps the draft when the name is taken', async () => {
  workspace.entries = [{ name: 'skills', type: 'dir', size: null, mtime: null }]
  workspace.listings = { skills: [] }
  vi.mocked(createWorkspaceDir).mockImplementationOnce(() =>
    Promise.reject(
      Object.assign(new ApiError('exists', 409, 'WORKSPACE_EXISTS'), { status: 409, code: 'WORKSPACE_EXISTS' })
    )
  )
  await renderWorkspace({ canCreateFolder: true })

  const add = container?.querySelector<HTMLButtonElement>('button[aria-label="New folder in skills"]')
  await act(async () => add?.click())
  const name = container?.querySelector<HTMLInputElement>('input[aria-label="New folder path"]')
  await changeValue(name!, 'reference')
  await clickButton('Create folder')
  await act(async () => Promise.resolve())

  expect(createWorkspaceDir).toHaveBeenCalledWith('agent-a', 'skills/reference')
  expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
    'A file or folder with that name already exists.'
  )
  expect(container?.querySelector<HTMLInputElement>('input[aria-label="New folder path"]')?.value).toBe('reference')

  await clickButton('Create folder')
  await act(async () => Promise.resolve())
  expect(vi.mocked(createWorkspaceDir).mock.calls.at(-1)).toEqual(['agent-a', 'skills/reference'])
  expect(container?.querySelector('input[aria-label="New folder path"]')).toBeNull()
})

it('keeps the server reason for a folder refusal that is not a name collision', async () => {
  workspace.entries = [{ name: 'README.md', type: 'file', size: workspace.file.size, mtime: workspace.file.mtime }]
  const busy = 'workspace/mkdir failed: the agent is working in this workspace; retry when it is idle'
  vi.mocked(createWorkspaceDir).mockImplementationOnce(() =>
    Promise.reject(Object.assign(new ApiError(busy, 409, 'WORKSPACE_STALE'), { status: 409, code: 'WORKSPACE_STALE' }))
  )
  await renderWorkspace({ canCreateFolder: true })
  await clickButton('New folder')
  const name = container?.querySelector<HTMLInputElement>('input[aria-label="New folder path"]')
  await changeValue(name!, 'drafts')
  await clickButton('Create folder')
  await act(async () => Promise.resolve())

  expect(container?.querySelector('[role="alert"]')?.textContent).toBe(busy)
})

it('hides folder creation when the serving daemon predates it', async () => {
  workspace.entries = [{ name: 'skills', type: 'dir', size: null, mtime: null }]
  workspace.listings = { skills: [] }
  await renderWorkspace()

  const labels = Array.from(container!.querySelectorAll('button')).map(
    (button) => button.getAttribute('aria-label') ?? button.textContent?.trim()
  )
  expect(labels).toContain('Add file')
  expect(labels).toContain('Add file in skills')
  expect(labels).not.toContain('New folder')
  expect(labels).not.toContain('New folder in skills')
})

it('cancels a folder draft with Escape without creating anything', async () => {
  workspace.entries = [{ name: 'README.md', type: 'file', size: workspace.file.size, mtime: workspace.file.mtime }]
  await renderWorkspace({ canCreateFolder: true })
  await clickButton('New folder')
  expect(container?.querySelector('input[aria-label="New folder path"]')).not.toBeNull()

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  })
  expect(container?.querySelector('input[aria-label="New folder path"]')).toBeNull()
  expect(createWorkspaceDir).not.toHaveBeenCalled()
})

it('navigates back to the root from the breadcrumb root label', async () => {
  workspace.entries = [{ name: 'docs', type: 'dir', size: null, mtime: null }]
  workspace.listings = {
    docs: [{ name: 'README.md', type: 'file', size: workspace.file.size, mtime: workspace.file.mtime }]
  }
  await renderWorkspace()
  await clickButton('docs')
  await act(async () => Promise.resolve())
  await clickButton('README.md')

  const nav = container!.querySelector<HTMLElement>('nav[aria-label="Workspace path"]')!
  const rootCrumb = Array.from(nav.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === 'workspace'
  )
  expect(rootCrumb).toBeDefined()
  await act(async () => rootCrumb?.click())

  await clickButton('Add file')
  const path = container?.querySelector<HTMLInputElement>('input[aria-label="New file path"]')
  await changeValue(path!, 'top.md')
  await clickButton('Save changes')
  expect(writeWorkspaceFile).toHaveBeenCalledWith('agent-a', 'top.md', { content: '' })
})

it('keeps file identity in the breadcrumb and confirms deletion in a dialog', async () => {
  workspace.entries = [
    {
      name: 'README.md',
      type: 'file',
      size: workspace.file.size,
      mtime: workspace.file.mtime
    }
  ]
  await renderWorkspace()
  await clickButton('README.md')

  const previewPane = container?.querySelector('[data-file-browser-pane="preview"]')
  expect(previewPane?.textContent).not.toContain('README.md')
  await clickButton('Delete')
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain('Delete this file?')
  expect(dialog.textContent).toContain('be undone.')
  expect(deleteWorkspaceFile).not.toHaveBeenCalled()

  const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Delete')
  await act(async () => confirm?.click())
  expect(deleteWorkspaceFile).toHaveBeenCalledWith('agent-a', 'README.md', workspace.file.mtime)
})

it('reopens the mobile preview before confirming deletion from the file list', async () => {
  mobile.value = true
  workspace.entries = [
    {
      name: 'README.md',
      type: 'file',
      size: workspace.file.size,
      mtime: workspace.file.mtime
    }
  ]
  await renderWorkspace()
  await clickButton('README.md')

  const previewPane = container?.querySelector('[data-file-browser-pane="preview"]')
  const back = container?.querySelector<HTMLButtonElement>('button[aria-label="Back to files"]')
  expect(back).not.toBeNull()
  await act(async () => back?.click())
  expect(previewPane?.classList.contains('hidden')).toBe(true)

  await clickButton('Delete')
  expect(previewPane?.classList.contains('flex')).toBe(true)
  expect(previewPane?.classList.contains('hidden')).toBe(false)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Delete this file?')
})

it('returns mobile Cancel and Escape to the existing file preview', async () => {
  mobile.value = true
  workspace.entries = [
    {
      name: 'README.md',
      type: 'file',
      size: workspace.file.size,
      mtime: workspace.file.mtime
    }
  ]
  await renderWorkspace()
  await clickButton('README.md')
  await clickButton('Edit')
  const breadcrumb = container?.querySelector<HTMLElement>('nav[aria-label="Workspace path"]')
  expect(breadcrumb?.textContent).toContain('README.md')
  expect(breadcrumb?.closest('.cardhead')?.textContent).toContain('Save changes')
  expect(container?.textContent).not.toContain('Editing')
  await clickButton('Cancel')

  const previewPane = container?.querySelector('[data-file-browser-pane="preview"]')
  expect(previewPane?.classList.contains('flex')).toBe(true)
  expect(previewPane?.classList.contains('hidden')).toBe(false)
  expect(container?.querySelector('form[aria-label="Edit README.md"]')).toBeNull()

  await clickButton('Edit')
  await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  expect(previewPane?.classList.contains('flex')).toBe(true)
  expect(previewPane?.classList.contains('hidden')).toBe(false)
  expect(container?.querySelector('form[aria-label="Edit README.md"]')).toBeNull()
})
