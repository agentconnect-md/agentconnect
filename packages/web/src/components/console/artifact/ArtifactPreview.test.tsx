// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true,"navigation":{"disableChildFrameNavigation":true}}}
// A frame gets a window but never navigates, so nothing reaches the network; a stub stands in for the shim.

import { MessageChannel as NodeChannel } from 'node:worker_threads'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactManifestFile, ArtifactRevisionDto } from '@/lib/artifact'
import { SHIM_READY_MS } from '@/lib/artifact-content/viewer-path'
import { PREVIEW_ANSWER_MS } from '@/lib/artifact-preview'

const bytes = vi.hoisted(() => ({ fetch: vi.fn() }))
const viewer = vi.hoisted(() => ({ build: vi.fn(), read: vi.fn() }))
vi.mock('@/lib/artifact-download', () => ({ fetchArtifactFile: bytes.fetch }))
vi.mock('@/lib/artifact-preview', async (original) => ({
  ...(await original<typeof import('@/lib/artifact-preview')>()),
  loadViewerBuild: viewer.build,
  consoleViewer: () => ({ read: viewer.read })
}))

import { ArtifactPreview } from './ArtifactPreview'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const DOMAIN = 'example-usercontent.net'
const FILE_URL = async (path: string) => ({ url: `https://store.example.test/${path}` })
const ORIGIN = `https://a${ID.replaceAll('-', '')}r3.${DOMAIN}`
const BUILD = '0123456789abcdef'
const ENTRY = `/__ac/viewer/${BUILD}/index.html?kind=pdf&file=%2Freport.pdf`

function revision(): ArtifactRevisionDto {
  const files: ArtifactManifestFile[] = [
    { path: 'report.pdf', mediaType: 'application/pdf', sha256: '0'.repeat(64), bytes: 8 }
  ]
  return {
    artifactId: ID,
    number: 3,
    latestRevision: 3,
    entry: 'report.pdf',
    entryMediaType: 'application/pdf',
    fileCount: 1,
    totalBytes: 8,
    producedBy: { agentId: 'agent-1', name: 'Atlas' },
    producedInSessionId: 'session-1',
    createdAt: '2026-11-25T10:00:00.000Z',
    manifest: { entry: 'report.pdf', files }
  }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let shim: { postMessage: ReturnType<typeof vi.fn> }

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => await Promise.resolve())
}

async function render(notice?: ReactNode) {
  await act(async () => {
    root.render(
      <ArtifactPreview
        artifactId={ID}
        revision={revision()}
        title="Report"
        domain={DOMAIN}
        kind="pdf"
        fileUrl={FILE_URL}
        notice={notice}
        fallback={<p data-testid="fallback">Download</p>}
      />
    )
  })
  await flush()
  const frame = container.querySelector('iframe')
  if (frame) Object.defineProperty(frame, 'contentWindow', { configurable: true, get: () => shim })
  return frame
}

function fromShim(data: unknown, options: { origin?: string; source?: unknown } = {}) {
  act(() => {
    const event = new MessageEvent('message', { data, origin: options.origin ?? ORIGIN })
    Object.defineProperty(event, 'source', { value: options.source ?? shim })
    window.dispatchEvent(event)
  })
}

const fellBack = () => container.querySelector('[data-testid="fallback"]') !== null

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  bytes.fetch.mockReset().mockImplementation(async () => new Blob(['%PDF-1.7'], { type: 'application/pdf' }))
  viewer.read
    .mockReset()
    .mockImplementation(async (path: string) =>
      path === `${BUILD}/index.html`
        ? { mediaType: 'text/html', bytes: new TextEncoder().encode(`viewer:${path}`).buffer }
        : null
    )
  viewer.build.mockReset().mockResolvedValue(BUILD)
  vi.stubGlobal('MessageChannel', NodeChannel)
  shim = { postMessage: vi.fn() }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  for (const call of shim.postMessage.mock.calls) for (const port of call[2] ?? []) port.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('ArtifactPreview', () => {
  it('frames the revision’s shim on its own origin with only scripts and same-origin', async () => {
    const frame = (await render())!
    expect(frame.getAttribute('src')).toBe(`${ORIGIN}/__ac/shim`)
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin')
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
  })

  it('opens the viewer page for the entry and answers its files and the entry over the port', async () => {
    await render()
    fromShim({ t: 'ready' })
    const [message, target, ports] = shim.postMessage.mock.calls[0]!
    expect(message).toEqual({ t: 'port', entry: ENTRY })
    expect(target).toBe(ORIGIN)
    const port = ports[0] as MessagePort
    const replies: { id: number; status?: number; type?: string }[] = []
    port.onmessage = (event) => replies.push(event.data)
    port.postMessage({ id: 1, path: `/__ac/viewer/${BUILD}/index.html`, navigate: true, range: null })
    port.postMessage({ id: 2, path: '/report.pdf', navigate: false, range: null })
    port.postMessage({ id: 3, path: `/__ac/viewer/${BUILD}/other.js`, navigate: false, range: null })
    vi.useRealTimers()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const answer = (id: number) => replies.find((reply) => reply.id === id && reply.status !== undefined)
    expect(answer(1)).toMatchObject({ status: 200, type: 'text/html; charset=utf-8' })
    expect(answer(2)).toMatchObject({ status: 200, type: 'application/pdf' })
    expect(answer(3)).toMatchObject({ status: 404 })
    expect(viewer.read).toHaveBeenCalledWith(`${BUILD}/index.html`)
  })

  it('shows the frame once the viewer says the entry is drawn, and keeps it after the deadline', async () => {
    await render()
    fromShim({ t: 'ready' })
    fromShim({ t: 'viewer', state: 'ready' })
    expect(container.querySelector('[aria-busy="true"]')).toBeNull()
    act(() => void vi.advanceTimersByTime(PREVIEW_ANSWER_MS * 2))
    expect(fellBack()).toBe(false)
    expect(container.querySelector('iframe')).not.toBeNull()
  })

  it('falls back when the viewer cannot draw the entry', async () => {
    await render()
    fromShim({ t: 'ready' })
    fromShim({ t: 'viewer', state: 'failed' })
    expect(fellBack()).toBe(true)
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('keeps its notice above the frame while the viewer has the entry, and drops it with the frame', async () => {
    await render(<p data-testid="notice">Approximate</p>)
    const shown = () => container.querySelector('[data-testid="notice"]') !== null
    expect(shown()).toBe(true)
    fromShim({ t: 'ready' })
    fromShim({ t: 'viewer', state: 'ready' })
    expect(shown()).toBe(true)
    expect(container.querySelector('iframe')).not.toBeNull()
  })

  it('shows the fallback without the notice when the viewer fails', async () => {
    await render(<p data-testid="notice">Approximate</p>)
    fromShim({ t: 'ready' })
    fromShim({ t: 'viewer', state: 'failed' })
    expect(fellBack()).toBe(true)
    expect(container.querySelector('[data-testid="notice"]')).toBeNull()
  })

  it('falls back when the viewer never answers', async () => {
    await render()
    fromShim({ t: 'ready' })
    act(() => void vi.advanceTimersByTime(PREVIEW_ANSWER_MS - 1))
    expect(fellBack()).toBe(false)
    act(() => void vi.advanceTimersByTime(1))
    expect(fellBack()).toBe(true)
  })

  it('falls back when the shim has no service worker or never says ready', async () => {
    await render()
    fromShim({ t: 'unsupported', reason: 'no-service-worker' })
    expect(fellBack()).toBe(true)

    act(() => root.unmount())
    root = createRoot(container)
    await render()
    act(() => void vi.advanceTimersByTime(SHIM_READY_MS))
    expect(fellBack()).toBe(true)
  })

  it('falls back without a frame when the viewer files cannot be read', async () => {
    viewer.build.mockRejectedValue(new Error('404'))
    expect(await render()).toBeNull()
    expect(fellBack()).toBe(false)
    await act(async () => await vi.advanceTimersByTimeAsync(7_000))
    expect(fellBack()).toBe(true)
  })

  it('opens in the viewer once its files can be read again', async () => {
    viewer.build.mockRejectedValueOnce(new Error('503'))
    await render()
    await act(async () => await vi.advanceTimersByTimeAsync(1_000))
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(fellBack()).toBe(false)
  })

  it('shows loading, not a failed preview, while the entry cannot be read, and opens once it can', async () => {
    bytes.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await render()).toBeNull()
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(fellBack()).toBe(false)
    await act(async () => await vi.advanceTimersByTimeAsync(1_300))
    await flush()
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(fellBack()).toBe(false)
  })

  it('gives a slow entry its time: the viewer’s deadline starts once the entry is read', async () => {
    let arrive!: (blob: Blob) => void
    bytes.fetch.mockReturnValue(new Promise<Blob>((resolve) => (arrive = resolve)))
    await render()
    fromShim({ t: 'ready' })
    act(() => void vi.advanceTimersByTime(PREVIEW_ANSWER_MS * 2))
    expect(fellBack()).toBe(false)
    await act(async () => arrive(new Blob(['%PDF-1.7'], { type: 'application/pdf' })))
    await flush()
    act(() => void vi.advanceTimersByTime(PREVIEW_ANSWER_MS))
    expect(fellBack()).toBe(true)
  })

  it('hears only its own frame', async () => {
    await render()
    fromShim({ t: 'ready' })
    fromShim({ t: 'viewer', state: 'failed' }, { origin: 'https://evil.example.test' })
    fromShim({ t: 'viewer', state: 'failed' }, { source: {} })
    expect(fellBack()).toBe(false)
  })
})
