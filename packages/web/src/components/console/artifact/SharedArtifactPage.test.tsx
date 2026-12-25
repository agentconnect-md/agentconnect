// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://console.example.test/share/tok","settings":{"enableIframePageLoading":true,"navigation":{"disableChildFrameNavigation":true}}}

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SharedArtifactDto } from '@/lib/artifact'

const api = vi.hoisted(() => ({ read: vi.fn() }))
const auth = vi.hoisted(() => ({ configured: true, user: null as { email?: string } | null, reset: vi.fn() }))
const flow = vi.hoisted(() => ({ write: vi.fn() }))
const nav = vi.hoisted(() => ({ replace: vi.fn() }))
const bytes = vi.hoisted(() => ({ fetch: vi.fn(), url: vi.fn(), save: vi.fn() }))

vi.mock(import('@/lib/api'), async (importOriginal) => ({ ...(await importOriginal()), readSharedArtifact: api.read }))
vi.mock('@/lib/auth', () => ({
  isAuthConfigured: () => auth.configured,
  getUser: async () => auth.user,
  resetSession: auth.reset
}))
vi.mock('@/lib/flow-state', () => ({ writeFlowState: flow.write }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: nav.replace, push: vi.fn() }) }))
vi.mock('@/lib/artifact-download', () => ({
  sharedFileUrl: (token: string, revision?: number) => (path: string) => bytes.url(token, path, revision),
  fetchArtifactFile: bytes.fetch,
  downloadArtifactFiles: bytes.save
}))

vi.mock('next/dynamic', async () => {
  const { default: MarkdownView } = await import('@/components/console/MarkdownView')
  return { default: () => MarkdownView }
})

import { ApiError } from '@/lib/api'
import { SharedArtifactPage } from './SharedArtifactPage'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const DOMAIN = 'content.example.test'

function shared(
  entry: string,
  mediaType: string,
  audience: 'public' | 'org' = 'public',
  kind: 'latest' | 'revision' = 'latest',
  number = 4
): SharedArtifactDto {
  const files = [{ path: entry, mediaType, sha256: '0'.repeat(64), bytes: 12 }]
  return {
    artifactId: ID,
    title: 'Launch plan',
    kind,
    audience,
    organization: { name: 'Example Org' },
    sharedAt: '2026-11-20T10:00:00.000Z',
    notes: false,
    revision: {
      number,
      entry,
      entryMediaType: mediaType,
      fileCount: 1,
      totalBytes: 12,
      createdAt: '2026-11-19T10:00:00.000Z',
      manifest: { entry, files }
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

async function render(token = 'tok') {
  await act(async () => root.render(<SharedArtifactPage token={token} />))
  await settle()
}

const state = () => container.querySelector('[data-share-state]')?.getAttribute('data-share-state')

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: DOMAIN }
  auth.configured = true
  auth.user = null
  auth.reset.mockReset().mockResolvedValue('cleared')
  api.read.mockReset()
  flow.write.mockReset().mockReturnValue(true)
  nav.replace.mockReset()
  bytes.url.mockReset().mockResolvedValue({ url: 'https://store.example.test/signed' })
  bytes.fetch
    .mockReset()
    .mockImplementation(
      async (fileUrl: (path: string) => Promise<unknown>, file: { path: string; mediaType: string }) => {
        await fileUrl(file.path)
        return new Blob(['step one\nstep two'], { type: file.mediaType })
      }
    )
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete window.__AC_ENV
})

describe('the share page', () => {
  it('shows a spinner while the link is read', async () => {
    api.read.mockReturnValue(new Promise(() => {}))
    await render()
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(api.read).toHaveBeenCalledWith('tok')
  })

  it('shows the artifact with the user-generated-content banner, read through the link', async () => {
    api.read.mockResolvedValue(shared('plan.txt', 'text/plain'))
    await render()
    expect(state()).toBe('ready')
    const banner = container.querySelector('[data-share-ugc-banner]')!
    expect(banner.textContent).toContain('Shared by Example Org.')
    expect(container.querySelector('h1')!.textContent).toBe('Launch plan')
    expect(container.textContent).toContain('Example Org·Latest revision (r4)·Shared Nov 20, 2026')
    expect(container.textContent).toContain('step one')
    // The file route is asked for the revision the page read.
    expect(bytes.url).toHaveBeenCalledWith('tok', 'plan.txt', 4)
    expect(document.title).toBe('Launch plan')
    // Nothing of a session, conversation or workspace.
    expect(container.querySelector('nav')).toBeNull()
    expect(container.textContent).not.toMatch(/session|conversation|workspace/i)
  })

  it('gives a notes image that is not a revision file no source, and an ordinary artifact its images', async () => {
    const remote = () => container.querySelector('img[src^="https://outside.example.test"]') !== null
    bytes.fetch.mockImplementation(async (_url: unknown, file: { mediaType: string }) => {
      return new Blob(['# Plan\n\n![x](https://outside.example.test/a.png)'], { type: file.mediaType })
    })
    api.read.mockResolvedValue({ ...shared('plan.md', 'text/markdown'), notes: true })
    await render()
    expect(container.textContent).toContain('Plan')
    expect(remote()).toBe(false)
    act(() => root.unmount())
    root = createRoot(container)
    api.read.mockResolvedValue(shared('plan.md', 'text/markdown'))
    await render()
    expect(remote()).toBe(true)
  })

  it('names the revision as the latest one, even for an older control plane’s revision link (D45)', async () => {
    api.read.mockResolvedValue(shared('plan.txt', 'text/plain', 'public', 'latest', 6))
    await render()
    expect(container.querySelector('[data-share-kind]')!.textContent).toBe('Latest revision (r6)')
    act(() => root.unmount())
    root = createRoot(container)
    api.read.mockResolvedValue(shared('plan.txt', 'text/plain', 'public', 'revision', 2))
    await render()
    expect(container.querySelector('[data-share-kind]')!.textContent).toBe('Latest revision (r2)')
  })

  it('reads a latest link again when it moved on to a newer revision mid-view', async () => {
    api.read
      .mockResolvedValueOnce(shared('plan.txt', 'text/plain', 'public', 'latest', 4))
      .mockResolvedValueOnce(shared('plan.txt', 'text/plain', 'public', 'latest', 5))
    bytes.url
      .mockRejectedValueOnce(new ApiError('moved', 409, 'ARTIFACT_SHARE_REVISION_CHANGED'))
      .mockResolvedValue({ url: 'https://store.example.test/signed' })
    await render()
    expect(api.read).toHaveBeenCalledTimes(2)
    expect(bytes.url).toHaveBeenNthCalledWith(1, 'tok', 'plan.txt', 4)
    expect(bytes.url).toHaveBeenLastCalledWith('tok', 'plan.txt', 5)
    expect(state()).toBe('ready')
    expect(container.querySelector('[data-share-kind]')!.textContent).toBe('Latest revision (r5)')
    expect(container.textContent).toContain('step one')
  })

  it('does not read again for any other file refusal', async () => {
    api.read.mockResolvedValue(shared('plan.txt', 'text/plain'))
    bytes.url.mockRejectedValue(new ApiError('gone', 410, 'ARTIFACT_SHARE_REVOKED'))
    await render()
    expect(api.read).toHaveBeenCalledTimes(1)
  })

  it('names a risky file and where it comes from before it is saved', async () => {
    const press = async (label: RegExp) => {
      const button = [...document.querySelectorAll('button')].find((b) => label.test(b.textContent ?? ''))!
      await act(async () => button.click())
      await settle()
    }
    bytes.save.mockReset().mockResolvedValue(undefined)
    api.read.mockResolvedValue(shared('setup.exe', 'application/octet-stream'))
    await render()
    await press(/^Download$/)
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('setup.exe is a program (.exe)')
    expect(dialog.textContent).toContain('It comes from a person or agent in Example Org, not from this site')
    await press(/^Cancel$/)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(bytes.save).not.toHaveBeenCalled()
    await press(/^Download$/)
    await press(/^Download anyway$/)
    expect(bytes.save).toHaveBeenCalledTimes(1)

    act(() => root.unmount())
    root = createRoot(container)
    api.read.mockResolvedValue(shared('plan.txt', 'text/plain'))
    await render()
    await press(/^Download$/)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(bytes.save).toHaveBeenCalledTimes(2)
  })

  it('offers a report link only where the deployment names a contact', async () => {
    api.read.mockResolvedValue(shared('plan.txt', 'text/plain'))
    await render()
    expect(container.querySelector('[data-share-report]')).toBeNull()
    act(() => root.unmount())
    root = createRoot(container)
    window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: DOMAIN, ABUSE_REPORT_URL: 'https://example.test/report' }
    await render()
    const link = container.querySelector<HTMLAnchorElement>('[data-share-report]')!
    expect([link.href, link.rel]).toEqual(['https://example.test/report', 'noopener noreferrer'])
  })

  it('keeps the banner on an organization link too', async () => {
    api.read.mockResolvedValue(shared('plan.txt', 'text/plain', 'org'))
    await render()
    expect(container.querySelector('[data-share-ugc-banner]')!.textContent).toContain('Example Org')
  })

  it('runs an HTML entry on its revision’s content-domain origin', async () => {
    api.read.mockResolvedValue(shared('index.html', 'text/html'))
    await render()
    const frame = container.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe(`https://a${ID.replaceAll('-', '')}r4.${DOMAIN}/__ac/shim`)
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin')
    expect(bytes.fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    [new ApiError('gone', 410, 'ARTIFACT_SHARE_REVOKED'), 'revoked', 'This link has been revoked'],
    [new ApiError('no', 404, 'ARTIFACT_SHARE_NOT_FOUND'), 'notFound', 'This link doesn’t work'],
    [new ApiError('bad', 400), 'failed', 'This link couldn’t be opened']
  ])('answers %s with its own state', async (error, expected, title) => {
    api.read.mockRejectedValue(error)
    await render()
    expect(state()).toBe(expected)
    expect(container.querySelector('h1')!.textContent).toBe(title)
    expect(container.querySelector('[data-share-ugc-banner]')).toBeNull()
  })

  it('keeps loading through a server error, then says so with Try again', async () => {
    vi.useFakeTimers()
    try {
      api.read.mockRejectedValue(new ApiError('boom', 500))
      await act(async () => root.render(<SharedArtifactPage token="tok" />))
      await act(async () => await vi.advanceTimersByTimeAsync(500))
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
      for (let i = 0; i < 300; i++) await act(async () => await vi.advanceTimersByTimeAsync(500))
      expect(state()).toBe('failed')
      api.read.mockResolvedValue(shared('plan.txt', 'text/plain'))
      const again = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!
      await act(async () => again.click())
      await act(async () => await vi.advanceTimersByTimeAsync(500))
      expect(state()).toBe('ready')
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells a signed-in non-member that only members can open it, and offers another account', async () => {
    auth.user = { email: 'sam@example.test' }
    api.read.mockRejectedValue(new ApiError('members', 404, 'ARTIFACT_SHARE_MEMBERS_ONLY'))
    await render()
    expect(state()).toBe('membersOnly')
    expect(container.textContent).toContain('sam@example.test isn’t one')
    const other = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Sign in with another account'
    )!
    await act(async () => other.click())
    await settle()
    expect(flow.write).toHaveBeenCalledWith('returnTo', '/share/tok')
    expect(auth.reset).toHaveBeenCalled()
    expect(nav.replace).toHaveBeenCalledWith('/login')
  })

  it('sends a signed-out visitor of an organization link through sign-in and back', async () => {
    api.read.mockRejectedValue(new ApiError('sign in', 401))
    await render()
    expect(state()).toBe('signIn')
    expect(flow.write).toHaveBeenCalledWith('returnTo', '/share/tok')
    expect(nav.replace).toHaveBeenCalledWith('/login')
  })

  it('reads nothing where artifacts are not enabled', async () => {
    delete window.__AC_ENV
    await render()
    expect(state()).toBe('notEnabled')
    expect(api.read).not.toHaveBeenCalled()
  })

  it('reads nothing for a token the server could never have minted', async () => {
    await render('not%2Fa-token')
    expect(state()).toBe('notFound')
    expect(api.read).not.toHaveBeenCalled()
  })
})
