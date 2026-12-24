// @vitest-environment happy-dom

import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactDto } from '@/lib/artifact'

const api = vi.hoisted(() => ({
  getArtifact: vi.fn(),
  getArtifactRevision: vi.fn(),
  getArtifactFolder: vi.fn(),
  listNotesSourceMessages: vi.fn(),
  listNotesSourceTranscript: vi.fn(),
  fetchMeetingRecording: vi.fn(),
  fetchMeetingTranscript: vi.fn(),
  updateArtifact: vi.fn()
}))
const screen = vi.hoisted(() => ({ mobile: false }))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getArtifact: api.getArtifact,
  getArtifactRevision: api.getArtifactRevision,
  getArtifactFolder: api.getArtifactFolder,
  listNotesSourceMessages: api.listNotesSourceMessages,
  listNotesSourceTranscript: api.listNotesSourceTranscript,
  fetchMeetingRecording: api.fetchMeetingRecording,
  fetchMeetingTranscript: api.fetchMeetingTranscript,
  updateArtifact: api.updateArtifact
}))
vi.mock('@/lib/artifact-download', () => ({
  memberFileUrl: () => ({}),
  fetchArtifactFile: async () => new Blob(['# Notes'], { type: 'text/markdown' }),
  downloadArtifactRevision: vi.fn(),
  downloadArtifactFiles: vi.fn()
}))
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: ID }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => `/acme/notes/${ID}`,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() })
}))
vi.mock('@/components/marks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/marks')>()),
  AgentIconView: () => <span data-agent-icon="" />,
  PlatformMark: () => <span data-platform-mark="" />
}))
vi.mock('@/components/console/PlaygroundProvider', () => ({
  usePlayground: () => ({ openPlayground: vi.fn(), setPgInput: vi.fn() })
}))
vi.mock('@/components/console/search-open', () => ({ useSearchOpen: () => () => undefined }))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => screen.mobile, isMobileViewport: () => screen.mobile }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [{ id: AGENT, name: 'scribe', displayName: 'Scribe', icon: 'sparkles', runtime: 'claude' }],
    integrations: [{ id: INTEGRATION, platform: 'wecom' }]
  })
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1' }, orgPath: (path: string) => `/acme${path}` })
}))
vi.mock('@/components/console/Shell', () => ({
  useCrumbSlot: () => ({ register: () => undefined }),
  useMobileActionSlot: () => ({ register: () => undefined })
}))

import { ApiError } from '@/lib/api'
import { SessionArtifactViewer } from '@/components/console/artifact/SessionArtifactViewer'
import ArtifactView from './ArtifactView'
import NoteView from './NoteView'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const AGENT = '7d0c6c1e-3f0a-4b8e-9f51-0a1b2c3d4e5f'
const INTEGRATION = 'b1b1b1b1-1111-4111-8111-111111111111'
const summary = {
  number: 1,
  entry: 'notes.md',
  entryMediaType: 'text/markdown',
  fileCount: 1,
  totalBytes: 7,
  producedBy: { agentId: AGENT, name: 'Scribe' },
  producedInSessionId: 'session-1',
  createdAt: '2026-12-01T10:00:00.000Z'
}
const NOTES: ArtifactDto = {
  id: ID,
  title: 'Example group',
  notes: true,
  notesSource: { agentId: AGENT, integrationId: INTEGRATION, kind: 'group' },
  audience: { visibility: 'private', externalProvider: null, editorsAgentId: null },
  owner: null,
  viewerIsOwner: false,
  role: 'viewer',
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
  originSessionVisible: false,
  latestRevision: 1,
  forkedFrom: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  edit: { action: 'none', reason: null, agentId: null, session: null },
  revisions: [summary]
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

async function render(page: ReactNode = <NoteView />) {
  await act(async () => {
    root.render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{page}</SWRConfig>)
  })
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

beforeEach(() => {
  window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net' }
  screen.mobile = false
  api.getArtifact.mockReset().mockResolvedValue(NOTES)
  api.getArtifactRevision.mockReset().mockResolvedValue({
    ...summary,
    artifactId: ID,
    latestRevision: 1,
    manifest: {
      entry: 'notes.md',
      files: [{ path: 'notes.md', sha256: '0'.repeat(64), bytes: 7, mediaType: 'text/markdown' }]
    }
  })
  api.listNotesSourceMessages.mockReset().mockResolvedValue({
    messages: [
      { id: 'm1', ts: '2026-12-01T09:00:00.000Z', senderId: 'u1', senderKind: 'member', kind: 'text', text: 'hello' }
    ],
    nextCursor: null,
    gap: null
  })
  api.listNotesSourceTranscript.mockReset()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  delete window.__AC_ENV
  act(() => root.unmount())
  container.remove()
})

describe('the notes page', () => {
  it('heads the page like a session: title, kind chip, the agent’s card, icon-only actions, and no audience, update line or fork', async () => {
    await render()
    const header = container.querySelector('[data-artifact-header]')!
    expect(header.querySelector('h1')?.textContent).toBe('Example group')
    expect(header.querySelector('[data-notes-kind="group"]')?.textContent).toContain('Group')
    expect(header.querySelector('[data-header-people]')?.getAttribute('aria-label')).toContain('Scribe')
    expect(header.textContent).not.toMatch(/Private|Updated|Fork|Open session|Share|Download/)
    expect(header.querySelector('button[aria-label="Share"]')).not.toBeNull()
    expect(header.querySelector('button[aria-label="Download"]')).not.toBeNull()
  })

  it('renames the notes in place, as any artifact is renamed', async () => {
    api.updateArtifact.mockReset().mockResolvedValue({ ...NOTES, title: 'Design review' })
    await render()
    const header = container.querySelector('[data-artifact-header]')!
    await act(async () => header.querySelector<HTMLButtonElement>('button[aria-label="Rename"]')!.click())
    const input = header.querySelector('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Design review')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(api.updateArtifact).toHaveBeenCalledWith(ID, { title: 'Design review' })
    expect(header.querySelector('h1')?.textContent).toBe('Design review')
  })

  it('offers no rename to a viewer the notes were shared with', async () => {
    api.getArtifact.mockResolvedValue({ ...NOTES, permissions: { ...NOTES.permissions, rename: false } })
    await render()
    expect(container.querySelector('[data-artifact-header] button[aria-label="Rename"]')).toBeNull()
  })

  it('offers Open session when the Control Plane answers edit, and never Fork', async () => {
    api.getArtifact.mockResolvedValue({
      ...NOTES,
      edit: { action: 'edit', reason: null, agentId: AGENT, session: null }
    })
    await render()
    const header = container.querySelector('[data-artifact-header]')!
    expect(header.textContent).toContain('Open session')
    expect(header.textContent).not.toContain('Fork')
  })

  it('shows the conversation in the dock to whoever may read it', async () => {
    await render()
    expect(document.body.querySelector('[data-notes-source]')?.textContent).toContain('hello')
  })

  it('gives the notes the full width when the read answers 404', async () => {
    api.listNotesSourceMessages.mockReset().mockRejectedValue(new ApiError('not found', 404))
    await render()
    expect(container.querySelector('[data-artifact-header]')).not.toBeNull()
    expect(document.body.querySelector('[data-notes-source]')).toBeNull()
    // With no dock the divider reaches the page's edge, and the bar keeps no room for a Panels toggle.
    const column = container.querySelector('[data-artifact-column]')!
    expect(column.classList.contains('desktop:before:-left-[30px]')).toBe(true)
    expect(column.classList.contains('desktop:before:-right-[30px]')).toBe(true)
    expect(container.querySelector('[data-artifact-header]')!.classList.contains('desktop:max-wide:pr-11')).toBe(false)
  })

  it('runs the header’s divider from the nav’s edge to the dock, and clears the Panels toggle where the dock is a drawer', async () => {
    await render()
    const column = container.querySelector('[data-artifact-column]')!
    expect(column.classList.contains('desktop:before:-left-[30px]')).toBe(true)
    expect(column.classList.contains('desktop:before:right-0')).toBe(true)
    expect(column.classList.contains('desktop:max-wide:before:-right-[30px]')).toBe(true)
    const header = container.querySelector('[data-artifact-header]')!
    expect(header.classList.contains('border-b')).toBe(false)
    expect(header.classList.contains('desktop:max-wide:pr-11')).toBe(true)
  })

  it('switches between the notes and the conversation on a phone', async () => {
    screen.mobile = true
    await render()
    const toConversation = container.querySelector<HTMLButtonElement>('[data-notes-view="conversation"]')!
    await act(async () => toConversation.click())
    expect(container.querySelector('[data-notes-source]')?.textContent).toContain('hello')
  })
})

describe('notes opened from the Artifacts page (notes.md §7.3)', () => {
  const FOLDER = { id: 'c2c2c2c2-2222-4222-8222-222222222222', name: 'Notes' }
  const crumbs = () =>
    [...container.querySelectorAll('[data-artifact-header] a')].map((a) => [a.textContent, a.getAttribute('href')])

  beforeEach(() => {
    api.getArtifact.mockResolvedValue({ ...NOTES, folder: FOLDER })
    api.getArtifactFolder.mockReset().mockResolvedValue({ ...FOLDER, path: [], viewerIsOwner: false })
  })

  it('is the notes page, with its way back to the folder and the file’s details', async () => {
    await render(<ArtifactView />)
    const header = container.querySelector('[data-artifact-header]')!
    expect(header.querySelector('[data-notes-kind="group"]')).not.toBeNull()
    expect(document.body.querySelector('[data-notes-source]')?.textContent).toContain('hello')
    expect(crumbs()).toContainEqual(['Notes', `/acme/artifacts?folder=${FOLDER.id}`])
    for (const label of ['Rename', 'Share', 'Download', 'Revisions', 'Details'])
      expect(header.querySelector(`button[aria-label="${label}"]`), label).not.toBeNull()
  })

  it('leads nowhere near Artifacts when opened from Notes', async () => {
    await render()
    expect(crumbs().filter(([, href]) => href?.includes('/artifacts'))).toEqual([])
    expect(api.getArtifactFolder).not.toHaveBeenCalled()
  })

  it('shows the notes alone, full width, to a viewer the Control Plane refuses the conversation', async () => {
    api.listNotesSourceMessages.mockReset().mockRejectedValue(new ApiError('not found', 404))
    await render(<ArtifactView />)
    expect(document.body.querySelector('[data-notes-source]')).toBeNull()
    expect(document.body.querySelector('[data-session-dock], [role="tab"]')).toBeNull()
    expect(container.querySelector('[data-artifact-header] h1')?.textContent).toBe('Example group')
  })

  it('asks for no source for an artifact that is not notes', async () => {
    api.listNotesSourceMessages.mockClear()
    api.getArtifact.mockResolvedValue({ ...NOTES, notes: false, notesSource: null })
    await render(<ArtifactView />)
    expect(api.listNotesSourceMessages).not.toHaveBeenCalled()
    expect(container.querySelector('[data-notes-page]')).toBeNull()
  })

  it('switches between the notes and the conversation on a phone', async () => {
    screen.mobile = true
    await render(<ArtifactView />)
    await act(async () => container.querySelector<HTMLButtonElement>('[data-notes-view="conversation"]')!.click())
    expect(container.querySelector('[data-notes-source]')?.textContent).toContain('hello')
  })

  it('switches the same way in the viewer beside a session', async () => {
    await render(
      <SessionArtifactViewer
        viewer={{ artifactId: ID, path: null, placement: 'dock' }}
        onClose={() => undefined}
        onRevision={() => undefined}
        onPath={() => undefined}
      />
    )
    expect(container.querySelector('[data-notes-source]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-notes-view="conversation"]')!.click())
    expect(container.querySelector('[data-notes-source]')?.textContent).toContain('hello')
  })
})

describe('a meeting’s notes page', () => {
  const MEETING = '5e2a8c1d-6b7f-4a3e-9c2d-1f0e9d8c7b6a'
  const MEETING_NOTES: ArtifactDto = {
    ...NOTES,
    title: 'abc-defg-hij · Dec 1',
    notesSource: { agentId: AGENT, integrationId: null, kind: 'meeting', meetingId: MEETING }
  }
  const part = (n: number, startMs: number, endMs: number) => ({
    part: n,
    startMs,
    endMs,
    contentType: 'audio/ogg',
    bytes: 1024,
    url: `https://store.example.test/part-${n}?sig=1`,
    expiresAt: new Date(Date.now() + 900_000).toISOString()
  })
  const RECORDING = { meetingId: MEETING, state: 'ended', kept: true, partial: false, files: [part(1, 0, 60_000)] }
  const TRANSCRIPT = {
    startedAt: '2026-12-01T10:00:00.000Z',
    segments: [
      { startMs: 1_000, endMs: 3_000, speaker: 'Ada', text: 'welcome all' },
      { startMs: 4_000, endMs: 6_000, speaker: 'Grace', text: 'first topic' },
      { startMs: 60_000, endMs: 120_000, gap: 'browser_restarted' },
      { startMs: 121_000, endMs: 122_000, text: 'sorry, go on' }
    ]
  }
  const READ_ONLY: ArtifactDto['permissions'] = {
    rename: false,
    changeAudience: false,
    sharePublic: false,
    revokeShares: false,
    share: false,
    transferOwnership: false,
    setEditorsCanShare: false,
    delete: false,
    moderateLinks: false,
    move: false
  }

  beforeEach(() => {
    window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net', FEATURE_FLAGS: 'meetings' }
    api.getArtifact.mockResolvedValue(MEETING_NOTES)
    api.fetchMeetingRecording.mockReset().mockRejectedValue(new ApiError('gone', 410))
    api.fetchMeetingTranscript.mockReset().mockRejectedValue(new ApiError('not found', 404))
    api.listNotesSourceTranscript.mockResolvedValue({
      segments: [
        { seq: 3, at: '2026-12-01T10:00:10.000Z', endAt: '2026-12-01T10:00:20.000Z', text: 'next steps' },
        {
          seq: 2,
          at: '2026-12-01T09:59:00.000Z',
          endAt: '2026-12-01T09:59:10.000Z',
          speaker: 'Ada',
          text: 'welcome all'
        }
      ],
      gaps: [{ from: '2026-12-01T09:59:10.000Z', to: '2026-12-01T10:00:10.000Z' }],
      nextCursor: 'earlier',
      state: 'ended'
    })
  })

  it('reads a first-build meeting’s transcript through its daemon, under a Meeting chip', async () => {
    await render()
    expect(container.querySelector('[data-notes-kind="meeting"]')?.textContent).toContain('Meeting')
    expect(container.querySelector('[data-notes-invited-by]')).toBeNull()
    expect(api.listNotesSourceMessages).not.toHaveBeenCalled()
    expect(api.listNotesSourceTranscript).toHaveBeenCalledWith(ID, expect.objectContaining({ orgId: 'org-1' }))
    const transcript = document.body.querySelector('[data-notes-transcript]')!
    const segments = [...transcript.querySelectorAll('[data-transcript-segment]')].map((s) => s.textContent)
    expect(segments[0]).toContain('Ada')
    expect(segments[0]).toContain('welcome all')
    expect(segments[1]).toContain('Unknown speaker')
    expect(segments[1]).toContain('next steps')
    expect(transcript.querySelector('[data-notes-transcript-gap]')?.textContent).toContain('Not transcribed')
    expect(document.body.querySelector('[role="tab"]')?.textContent).toContain('Transcript')
  })

  it('shows a meeting service transcript whole beside the notes: day, speaker, time and text, unnamed speech and gaps', async () => {
    api.fetchMeetingTranscript.mockReset().mockResolvedValue({
      startedAt: '2026-12-01T10:00:00.000Z',
      segments: [
        { startMs: 0, endMs: 3_000, speaker: 'Ada', text: 'welcome all' },
        { startMs: 4_000, endMs: 6_000, speaker: 'Ada', text: 'first topic' },
        { startMs: 60_000, endMs: 120_000, gap: 'browser_restarted' },
        { startMs: 121_000, endMs: 122_000, text: 'sorry, go on' }
      ]
    })
    await render()
    expect(api.fetchMeetingTranscript).toHaveBeenCalledWith(MEETING, 'org-1')
    expect(api.listNotesSourceTranscript).not.toHaveBeenCalled()
    const transcript = document.body.querySelector('[data-notes-transcript]')!
    expect(transcript.querySelectorAll('[data-notes-day]')).toHaveLength(1)
    const segments = [...transcript.querySelectorAll('[data-transcript-segment]')]
    expect(segments.map((s) => s.querySelector('p')?.textContent)).toEqual([
      'welcome all',
      'first topic',
      'sorry, go on'
    ])
    expect(segments[1]!.textContent).toContain('Ada')
    expect(segments[1]!.querySelector('time')?.dateTime).toBe('2026-12-01T10:00:04.000Z')
    expect(segments[2]!.textContent).toContain('Unknown speaker')
    expect(transcript.querySelector('[data-notes-transcript-gap]')?.textContent).toContain('Not transcribed')
    expect(transcript.querySelector('button')).toBeNull()
  })

  describe('its recording, above the transcript (§8.4)', () => {
    // A media element that loads at once, and whose clock the test moves.
    const media = {
      paused: new WeakMap<HTMLMediaElement, boolean>(),
      at: new WeakMap<HTMLMediaElement, number>(),
      // What the browser has of the file: 4 is enough to play, 1 only its header.
      ready: 4
    }
    const audio = (n = 1) => document.body.querySelector<HTMLAudioElement>(`[data-notes-recording-part="${n}"] audio`)!
    const isPaused = (n = 1) => media.paused.get(audio(n)) ?? true
    const buttons = () => [...document.body.querySelectorAll<HTMLButtonElement>('[data-transcript-segment] button')]
    const playing = () =>
      [...document.body.querySelectorAll('[data-transcript-playing]')].map((s) => s.querySelector('p')!.textContent)
    const click = (el: HTMLElement) => act(async () => el.click())
    const reach = (seconds: number, n = 1) =>
      act(async () => {
        media.at.set(audio(n), seconds)
        audio(n).dispatchEvent(new Event('timeupdate'))
      })

    beforeEach(() => {
      api.fetchMeetingTranscript.mockReset().mockResolvedValue(TRANSCRIPT)
      api.fetchMeetingRecording.mockReset().mockResolvedValue(RECORDING)
      const proto = HTMLMediaElement.prototype
      media.ready = 4
      vi.spyOn(proto, 'readyState', 'get').mockImplementation(() => media.ready)
      vi.spyOn(proto, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
        return media.paused.get(this) ?? true
      })
      vi.spyOn(proto, 'currentTime', 'get').mockImplementation(function (this: HTMLMediaElement) {
        return media.at.get(this) ?? 0
      })
      vi.spyOn(proto, 'currentTime', 'set').mockImplementation(function (this: HTMLMediaElement, at: number) {
        media.at.set(this, at)
      })
      vi.spyOn(proto, 'play').mockImplementation(async function (this: HTMLMediaElement) {
        if (media.paused.get(this) === false) return
        media.paused.set(this, false)
        this.dispatchEvent(new Event('play'))
      })
      vi.spyOn(proto, 'pause').mockImplementation(function (this: HTMLMediaElement) {
        if (media.paused.get(this) !== false) return
        media.paused.set(this, true)
        this.dispatchEvent(new Event('pause'))
      })
    })
    afterEach(() => vi.restoreAllMocks())

    it('plays one segment and stops at its end, highlighted, with one button per recorded segment', async () => {
      await render()
      expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
        expect.stringMatching(/^Play Ada at /),
        expect.stringMatching(/^Play Grace at /)
      ])
      await click(buttons()[0]!)
      expect(media.at.get(audio())).toBe(0.7)
      expect(isPaused()).toBe(false)
      expect(playing()).toEqual(['welcome all'])
      expect(buttons()[0]!.getAttribute('aria-label')).toBe('Pause')
      await reach(3.2)
      expect(isPaused()).toBe(false)
      await reach(3.31)
      expect(isPaused()).toBe(true)
      expect(playing()).toEqual([])
    })

    it('shows a wait for sound at once on the button and the player, and a second press cancels it', async () => {
      await render()
      const waits = () => [
        document.body.querySelector('[data-notes-recording] [data-recording-loading]')?.textContent,
        buttons().map((b) => b.getAttribute('aria-label') === 'Loading. Press to cancel.')
      ]
      const says = (type: string) => act(async () => void audio().dispatchEvent(new Event(type)))
      media.ready = 1
      await click(buttons()[0]!)
      expect(waits()).toEqual(['Loading…', [true, false]])
      await click(buttons()[0]!)
      expect([isPaused(), ...waits()]).toEqual([true, undefined, [false, false]])
      await click(buttons()[1]!)
      expect(waits()).toEqual(['Loading…', [false, true]])
      media.ready = 4
      await says('playing')
      expect([isPaused(), ...waits()]).toEqual([false, undefined, [false, false]])
      expect(playing()).toEqual(['first topic'])
      // The download falls behind while it plays.
      media.ready = 2
      await says('waiting')
      expect(waits()).toEqual(['Loading…', [false, true]])
      // The player's own button cancels too.
      await act(async () => audio().pause())
      expect(waits()).toEqual([undefined, [false, false]])
    })

    it('stays cancelled when the file loads after the player’s own pause', async () => {
      media.ready = 0
      await render()
      await click(buttons()[0]!)
      await act(async () => audio().pause())
      media.ready = 4
      await act(async () => void audio().dispatchEvent(new Event('loadedmetadata')))
      expect([isPaused(), media.at.get(audio())]).toEqual([true, 0.7])
      expect(document.body.querySelector('[data-recording-loading]')).toBeNull()
    })

    it('marks a chat message, with no play button', async () => {
      api.fetchMeetingTranscript.mockResolvedValue({
        startedAt: '2026-12-01T10:00:00.000Z',
        segments: [
          { startMs: 0, endMs: 3_000, speaker: 'Ada', text: 'welcome all' },
          { startMs: 5_000, endMs: 5_000, speaker: 'Helper', text: 'noted', chat: true }
        ]
      })
      await render()
      const [said, posted] = [...document.body.querySelectorAll('[data-transcript-segment]')]
      expect(said!.querySelector('[data-transcript-chat]')).toBeNull()
      expect(posted!.querySelector('[data-transcript-chat]')?.textContent).toBe('Chat message')
      expect(posted!.textContent).toContain('Helper')
      expect([said!.querySelector('button') !== null, posted!.querySelector('button')]).toEqual([true, null])
    })

    it('pauses and goes on from its button, and switches to another segment', async () => {
      await render()
      await click(buttons()[0]!)
      await reach(2)
      await click(buttons()[0]!)
      expect(isPaused()).toBe(true)
      expect(playing()).toEqual([])
      await click(buttons()[0]!)
      expect([isPaused(), media.at.get(audio())]).toEqual([false, 2])
      await click(buttons()[1]!)
      expect(media.at.get(audio())).toBe(3.7)
      expect(playing()).toEqual(['first topic'])
      await reach(3.9)
      expect(isPaused()).toBe(false)
    })

    it('plays on past a segment’s end from the player’s own button', async () => {
      await render()
      await click(buttons()[0]!)
      await click(buttons()[0]!)
      await act(async () => void audio().play())
      expect(playing()).toEqual([])
      await reach(3.4)
      expect(isPaused()).toBe(false)
    })

    it('switches to the part a segment was recorded in, and pauses the other', async () => {
      api.fetchMeetingRecording.mockResolvedValue({
        ...RECORDING,
        partial: true,
        files: [part(1, 0, 60_000), part(2, 120_000, 180_000)]
      })
      await render()
      const shown = () => document.body.querySelector('[data-notes-recording-part]:not([hidden])')
      expect(shown()?.getAttribute('data-notes-recording-part')).toBe('1')
      expect(document.body.querySelector('[data-notes-recording-state="partial"]')).not.toBeNull()
      await click(buttons()[0]!)
      await click(buttons()[2]!)
      expect(shown()?.getAttribute('data-notes-recording-part')).toBe('2')
      expect([isPaused(1), isPaused(2), media.at.get(audio(2))]).toEqual([true, false, 0.7])
      expect(playing()).toEqual(['sorry, go on'])
    })

    it('asks for a fresh URL once when a download fails, then says so and offers a retry', async () => {
      await render()
      await click(buttons()[0]!)
      const fail = () => act(async () => void audio().dispatchEvent(new Event('error')))
      const fresh = {
        ...RECORDING,
        files: [{ ...RECORDING.files[0]!, url: 'https://store.example.test/part-1?sig=2' }]
      }
      api.fetchMeetingRecording.mockResolvedValue(fresh)
      await fail()
      expect(audio().getAttribute('src')).toBe('https://store.example.test/part-1?sig=2')
      expect(playing()).toEqual(['welcome all'])
      // A browser pauses the failed file; the segment still goes on from the fresh URL.
      const broken = vi.spyOn(HTMLMediaElement.prototype, 'error', 'get').mockReturnValue({ code: 2 } as MediaError)
      await act(async () => void audio().dispatchEvent(new Event('pause')))
      expect(playing()).toEqual(['welcome all'])
      broken.mockRestore()
      await fail()
      const alert = document.body.querySelector('[data-notes-recording] [role="alert"]')!
      expect(alert.textContent).toContain("Couldn't play the recording.")
      expect(playing()).toEqual([])
      expect(alert.querySelector('button')!.textContent).toBe('Try again')
    })

    it.each([
      ['preparing', () => Promise.resolve({ ...RECORDING, preparing: true, files: [] }), 'still being prepared'],
      ['none', () => Promise.reject(new ApiError('gone', 410)), 'No recording'],
      [
        'transcribed-only',
        () => Promise.resolve({ ...RECORDING, record: 'none', files: [] }),
        'This meeting was transcribed only; no audio was saved.'
      ],
      ['error', () => Promise.reject(new ApiError('down', 503)), "Couldn't load the recording."]
    ])('says a recording is %s and offers no button beside the transcript', async (state, read, text) => {
      api.fetchMeetingRecording.mockReset().mockImplementation(read)
      await render()
      expect(document.body.querySelector(`[data-notes-recording-state="${state}"]`)?.textContent).toContain(text)
      expect(document.body.querySelector('[data-notes-recording] audio')).toBeNull()
      expect(document.body.querySelectorAll('[data-transcript-segment]')).toHaveLength(3)
      expect(buttons()).toEqual([])
    })

    it('shows the recording alone for a meeting with no transcript', async () => {
      api.fetchMeetingTranscript.mockReset().mockRejectedValue(new ApiError('not found', 404))
      api.listNotesSourceTranscript.mockReset().mockRejectedValue(new ApiError('not found', 404))
      await render()
      expect(audio()).not.toBeNull()
      expect(document.body.querySelector('[data-notes-transcript]')?.textContent).toBe('No transcript')
    })

    it('is in the transcript’s tab on a phone', async () => {
      screen.mobile = true
      await render()
      expect(audio()).toBeNull()
      await click(container.querySelector<HTMLButtonElement>('[data-notes-view="transcript"]')!)
      expect(audio()).not.toBeNull()
    })

    it.each([
      ['upright', true],
      ['sideways', false]
    ])('keeps its player when a phone held %s is turned while a shared screen fills it', async (_, upright) => {
      vi.spyOn(window, 'matchMedia').mockImplementation(
        (query) => ({ matches: query.includes('max-height'), addEventListener() {}, removeEventListener() {} }) as never
      )
      const shared = { ...RECORDING.files[0], share: 1, presenter: 'Ada', url: 'https://store.example.test/screen-1' }
      api.fetchMeetingRecording.mockResolvedValue({ ...RECORDING, screens: { partial: false, files: [shared] } })
      screen.mobile = upright
      await render()
      if (upright) await click(container.querySelector<HTMLButtonElement>('[data-notes-view="transcript"]')!)
      await reach(1)
      const player = audio()
      await click(document.body.querySelector<HTMLButtonElement>('[aria-label="Enlarge"]')!)
      expect(document.body.querySelector('[data-full-picture]')).not.toBeNull()
      expect(audio()).toBe(player)
      screen.mobile = !upright
      await render()
      expect(document.body.querySelector('[data-full-picture]')).not.toBeNull()
      expect(audio()).toBe(player)
      vi.restoreAllMocks()
    })

    it('plays a paused segment from its start after a phone switched to the notes and back', async () => {
      screen.mobile = true
      await render()
      const tab = (view: string) => document.body.querySelector<HTMLElement>(`[data-notes-view="${view}"]`)!
      await click(tab('transcript'))
      await click(buttons()[0]!)
      await reach(2)
      await click(buttons()[0]!)
      await click(tab('notes'))
      await click(tab('transcript'))
      await click(buttons()[0]!)
      expect(isPaused()).toBe(false)
      expect(playing()).toEqual(['welcome all'])
    })
  })

  it('says a transcript was deleted, and offers a retry only when the read failed', async () => {
    api.fetchMeetingTranscript.mockReset().mockRejectedValue(new ApiError('gone', 410))
    await render()
    const expired = document.body.querySelector('[data-notes-transcript-state="expired"]')!
    expect(expired.textContent).toContain('Transcript deleted')
    expect(expired.querySelector('button')).toBeNull()
    expect(api.listNotesSourceTranscript).not.toHaveBeenCalled()
  })

  it('reads the meeting service again on Retry', async () => {
    api.fetchMeetingTranscript.mockReset().mockRejectedValue(new ApiError('unavailable', 503))
    await render()
    const unavailable = document.body.querySelector('[data-notes-transcript-state="unavailable"]')!
    await act(async () => unavailable.querySelector('button')!.click())
    expect(api.fetchMeetingTranscript).toHaveBeenCalledTimes(2)
    expect(api.listNotesSourceTranscript).not.toHaveBeenCalled()
  })

  it('names who invited the notetaker beside the Meeting chip', async () => {
    api.fetchMeetingRecording.mockReset().mockResolvedValue({ ...RECORDING, files: [], invitedBy: 'Dana Example' })
    await render()
    expect(api.fetchMeetingRecording).toHaveBeenCalledWith(MEETING, 'org-1')
    expect(container.querySelector('[data-notes-invited-by]')?.textContent).toBe('Invited by Dana Example')
  })

  it('reads an earlier page on request', async () => {
    await render()
    api.listNotesSourceTranscript.mockResolvedValueOnce({
      segments: [{ seq: 1, at: '2026-12-01T09:58:00.000Z', endAt: '2026-12-01T09:58:10.000Z', text: 'x' }],
      state: 'ended'
    })
    const earlier = [...document.body.querySelectorAll<HTMLButtonElement>('[data-notes-transcript] button')].find(
      (b) => b.textContent === 'Load earlier'
    )!
    await act(async () => earlier.click())
    for (let i = 0; i < 4; i++)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    expect(api.listNotesSourceTranscript).toHaveBeenLastCalledWith(ID, expect.objectContaining({ cursor: 'earlier' }))
    expect(document.body.querySelector('[data-transcript-segment="1"] p')?.textContent).toBe('x')
  })

  it('still offers earlier pages when the newest page holds only silence', async () => {
    api.listNotesSourceTranscript.mockReset().mockResolvedValueOnce({
      segments: [{ seq: 3, at: '2026-12-01T10:00:10.000Z', endAt: '2026-12-01T10:00:20.000Z', text: ' ' }],
      nextCursor: 'earlier',
      state: 'ended'
    })
    await render()
    const transcript = document.body.querySelector('[data-notes-transcript]')!
    expect(transcript.textContent).not.toContain('No transcript')
    const earlier = [...transcript.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Load earlier'
    )
    expect(earlier).toBeDefined()
  })

  it('gives the notes the full width when the transcript read answers 404', async () => {
    api.listNotesSourceTranscript.mockReset().mockRejectedValue(new ApiError('not found', 404))
    await render()
    expect(container.querySelector('[data-artifact-header]')).not.toBeNull()
    expect(document.body.querySelector('[data-notes-transcript]')).toBeNull()
  })

  it('reads no transcript with the meetings flag off', async () => {
    window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net' }
    await render()
    expect(api.fetchMeetingTranscript).not.toHaveBeenCalled()
    expect(api.listNotesSourceTranscript).not.toHaveBeenCalled()
    expect(api.listNotesSourceMessages).not.toHaveBeenCalled()
    expect(api.fetchMeetingRecording).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-notes-transcript]')).toBeNull()
  })

  it('offers a member who attended no rename', async () => {
    api.getArtifact.mockResolvedValue({ ...MEETING_NOTES, permissions: READ_ONLY })
    await render()
    expect(container.querySelector('[data-artifact-header] button[aria-label="Rename"]')).toBeNull()
  })

  it('switches between the notes and the transcript on a phone', async () => {
    screen.mobile = true
    await render()
    const toTranscript = container.querySelector<HTMLButtonElement>('[data-notes-view="transcript"]')!
    expect(toTranscript.textContent).toBe('Transcript')
    await act(async () => toTranscript.click())
    expect(container.querySelector('[data-notes-transcript]')?.textContent).toContain('welcome all')
  })
})
