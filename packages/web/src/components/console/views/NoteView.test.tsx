// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactDto } from '@/lib/artifact'

const api = vi.hoisted(() => ({
  getArtifact: vi.fn(),
  getArtifactRevision: vi.fn(),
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
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => screen.mobile }))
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

async function render() {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NoteView />
      </SWRConfig>
    )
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

describe('a meeting’s notes page', () => {
  const MEETING = '5e2a8c1d-6b7f-4a3e-9c2d-1f0e9d8c7b6a'
  const MEETING_NOTES: ArtifactDto = {
    ...NOTES,
    title: 'abc-defg-hij · Dec 1',
    notesSource: { agentId: AGENT, integrationId: null, kind: 'meeting', meetingId: MEETING }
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
    api.fetchMeetingRecording.mockReset().mockResolvedValue({ meetingId: MEETING, invitedBy: 'Dana Example' })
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
