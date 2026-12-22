// @vitest-environment happy-dom

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dialog } from '@/components/ui/Dialog'
import {
  GithubConnectedBanner,
  GithubPrivateReposNotice,
  GithubRepositoryField,
  GithubRepositoryOption,
  GitUrlTileFields,
  RepositoryAccessField,
  WorkspaceBranchField,
  WorkingSubdirectoryField,
  WorkspaceModeField
} from './WorkspaceFormFields'

let root: Root | undefined
let container: HTMLDivElement | undefined

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

async function render(element: ReactNode) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(element))
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  delete window.__AC_ENV
})

describe('WorkspaceFormFields', () => {
  it("links an organization GitHub App's slug to its page on GitHub", async () => {
    await render(<GithubConnectedBanner onManage={() => undefined} appSlug="review-example" />)

    expect(container?.textContent).toContain('Connected with review-example')
    const link = container?.querySelector('a')
    expect(link?.getAttribute('href')).toBe('https://github.com/apps/review-example')
    expect(link?.getAttribute('target')).toBe('_blank')
  })

  it('keeps missing private repositories informational and links to Profile', async () => {
    await render(<GithubPrivateReposNotice profileHref="/acme/profile#sign-in-methods" />)

    expect(container?.textContent).toContain('Public repositories are shown.')
    const link = container?.querySelector('a')
    expect(link?.textContent).toBe('Link your GitHub profile')
    expect(link?.getAttribute('href')).toBe('/acme/profile#sign-in-methods')
    expect(container?.querySelector('[class*="status-error"]')).toBeNull()
  })

  it('names the clone URL field by its label alone and describes it with the hint', async () => {
    await render(
      <GitUrlTileFields
        url="ftp://example.test/repo.git"
        urlHint="Enter a full https:// or ssh:// clone URL."
        branch=""
        agentDir=""
        worktree={false}
        worktreeLabel="Worktree"
        onUrlChange={() => undefined}
        onBranchChange={() => undefined}
        onAgentDirChange={() => undefined}
        onWorktreeChange={() => undefined}
      />
    )

    const input = container!.querySelector<HTMLInputElement>('input[value="ftp://example.test/repo.git"]')!
    expect([...(input.labels ?? [])].map((label) => label.textContent)).toEqual(['Clone URL'])
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Enter a full https:// or ssh:// clone URL.'
    )
  })

  it('describes the working subdirectory with its error and marks it invalid', async () => {
    await render(
      <WorkingSubdirectoryField value="../outside" error="Stay inside the repository." onChange={() => undefined} />
    )

    const input = container!.querySelector('input')!
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Stay inside the repository.'
    )
  })

  it('uses one workspace source picker for create and edit flows', async () => {
    window.__AC_ENV = { FEATURE_FLAGS: 'git-url' }
    const onChange = vi.fn()
    await render(<WorkspaceModeField value="scratch" onChange={onChange} />)

    // Every code host the console has a pane for is always offered; a deployment that
    // configures none says so in the pane the tile opens, never by dropping the tile. The
    // last tile clones any other Git server with no credential at all.
    const buttons = Array.from(container?.querySelectorAll('button') ?? [])
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Scratch',
      'GitHub',
      'GitLab',
      'Azure DevOps',
      'Gitea',
      'Git URL'
    ])
    // The tiles are compact chips, so each one's one-line description is its tooltip.
    expect(buttons.map((button) => button.getAttribute('title'))).toEqual([
      'Fresh empty directory.',
      'Clone a repo on a branch.',
      'Clone a project on a branch.',
      'Clone a repo on a branch.',
      'Clone a repo on a branch.',
      'Clone any Git server anonymously.'
    ])
    expect(buttons.map((button) => button.getAttribute('aria-checked'))).toEqual([
      'true',
      'false',
      'false',
      'false',
      'false',
      'false'
    ])
    // The accent style alone says which tile is on — no check glyph crowds the chip.
    expect(buttons[0]?.className).toContain('ptile on')
    expect(container?.innerHTML).not.toContain('lucide-check')

    await act(async () => buttons[1]?.click())
    expect(onChange).toHaveBeenCalledWith('github')
    await act(async () => buttons[2]?.click())
    expect(onChange).toHaveBeenCalledWith('gitlab')
    await act(async () => buttons[3]?.click())
    expect(onChange).toHaveBeenCalledWith('azure-devops')
    await act(async () => buttons[4]?.click())
    expect(onChange).toHaveBeenCalledWith('gitea')
    await act(async () => buttons[5]?.click())
    expect(onChange).toHaveBeenCalledWith('giturl')
  })

  it('offers the Git URL tile only where the git-url flag is on', async () => {
    window.__AC_ENV = {}
    await render(<WorkspaceModeField value="scratch" onChange={vi.fn()} />)

    const labels = Array.from(container?.querySelectorAll('button') ?? []).map((button) => button.textContent)
    expect(labels).toEqual(['Scratch', 'GitHub', 'GitLab', 'Azure DevOps', 'Gitea'])
  })

  it('keeps the Git URL tile for a workspace already on one, flag or not', async () => {
    window.__AC_ENV = {}
    await render(<WorkspaceModeField value="giturl" onChange={vi.fn()} />)

    const buttons = Array.from(container?.querySelectorAll('button') ?? [])
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Scratch',
      'GitHub',
      'GitLab',
      'Azure DevOps',
      'Gitea',
      'Git URL'
    ])
    expect(buttons[5]?.getAttribute('aria-checked')).toBe('true')
  })

  it('returns the shared repository access vocabulary', async () => {
    const onChange = vi.fn()
    await render(
      <RepositoryAccessField
        repositorySelected
        value="read"
        open
        onToggle={() => undefined}
        onClose={() => undefined}
        onChange={onChange}
      />
    )

    // The list portals out of the field.
    const writeButton = Array.from(document.querySelectorAll('[data-anchored-flyout] button')).find((button) =>
      button.textContent?.startsWith('Read & write')
    ) as HTMLButtonElement | undefined
    expect(writeButton?.getAttribute('role')).toBe('menuitemradio')
    expect(writeButton?.textContent).toContain('Push, open PRs & run GitHub Actions')

    await act(async () => writeButton?.click())
    expect(onChange).toHaveBeenCalledWith('write')
  })

  it('keeps the repository menu open while its list or the dialog body scrolls', async () => {
    const onClose = vi.fn()
    await render(
      <div className="modalbody">
        <GithubRepositoryField
          value="agentconnect-md/agentconnect"
          loading={false}
          open
          query=""
          onToggle={() => undefined}
          onClose={onClose}
          onQueryChange={() => undefined}
        >
          <GithubRepositoryOption
            fullName="agentconnect-md/agentconnect"
            description="Repository"
            onSelect={() => undefined}
          />
        </GithubRepositoryField>
      </div>
    )

    const menu = document.body.querySelector('[data-anchored-flyout]')
    await act(async () => menu?.dispatchEvent(new Event('scroll')))
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => container?.querySelector('.modalbody')?.dispatchEvent(new Event('scroll')))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('opens the repository menu inside its dialog, where the search box can hold focus', async () => {
    const field = (open: boolean) => (
      <Dialog onClose={() => undefined}>
        <GithubRepositoryField
          value=""
          loading={false}
          open={open}
          query=""
          onToggle={() => undefined}
          onClose={() => undefined}
          onQueryChange={() => undefined}
        >
          <GithubRepositoryOption
            fullName="example-org/example-repo"
            description="Repository"
            onSelect={() => undefined}
          />
        </GithubRepositoryField>
      </Dialog>
    )
    await render(field(false))
    await act(async () => root?.render(field(true)))

    const dialog = document.querySelector('[role="dialog"]')!
    const search = dialog.querySelector<HTMLInputElement>('[data-anchored-flyout] input')
    expect(search).not.toBeNull()
    expect(document.activeElement).toBe(search)
  })

  it('closes an open repository menu on Escape without closing its dialog, and hands focus back to the trigger', async () => {
    const closeDialog = vi.fn()
    const closeMenu = vi.fn()
    const field = (open: boolean) => (
      <Dialog onClose={closeDialog}>
        <GithubRepositoryField
          value=""
          loading={false}
          open={open}
          query=""
          onToggle={() => undefined}
          onClose={closeMenu}
          onQueryChange={() => undefined}
        >
          {null}
        </GithubRepositoryField>
      </Dialog>
    )
    await render(field(false))
    await act(async () => root?.render(field(true)))

    const search = document.querySelector<HTMLInputElement>('[data-anchored-flyout] input')!
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })

    expect(closeMenu).toHaveBeenCalledTimes(1)
    expect(closeDialog).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(document.querySelector('button[aria-haspopup="dialog"]'))
  })
  it('closes the access and branch lists on Escape without closing their dialog, and returns focus to the trigger', async () => {
    const closeDialog = vi.fn()
    const closeList = vi.fn()
    const fields = (open: 'access' | 'branch' | null) => (
      <Dialog onClose={closeDialog} ariaLabel="Workspace">
        <RepositoryAccessField
          repositorySelected
          value="read"
          open={open === 'access'}
          onToggle={() => undefined}
          onClose={closeList}
          onChange={() => undefined}
        />
        <WorkspaceBranchField
          repositorySelected
          value="main"
          branches={['main', 'release']}
          defaultBranch="main"
          open={open === 'branch'}
          query=""
          onToggle={() => undefined}
          onClose={closeList}
          onQueryChange={() => undefined}
          onChange={() => undefined}
        />
      </Dialog>
    )
    const escape = () =>
      act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
      })
    await render(fields(null))

    await act(async () => root?.render(fields('access')))
    // The list enters at the checked choice.
    expect(document.activeElement?.getAttribute('aria-checked')).toBe('true')
    await escape()
    expect(closeList).toHaveBeenCalledTimes(1)
    expect(document.activeElement?.getAttribute('aria-haspopup')).toBe('menu')

    await act(async () => root?.render(fields('branch')))
    expect(document.activeElement).toBe(document.querySelector('[data-anchored-flyout] input'))
    await escape()
    expect(closeList).toHaveBeenCalledTimes(2)
    expect(document.activeElement?.getAttribute('aria-haspopup')).toBe('dialog')
    expect(closeDialog).not.toHaveBeenCalled()
  })
})
