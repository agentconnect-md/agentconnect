// @vitest-environment happy-dom
// A meeting's recording page (google-meeting-service.md §8.4): parts, the kept label, the notes link, and the refusals.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeetingRecordingDto } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(async (): Promise<unknown> => undefined),
  transcript: vi.fn(async (): Promise<unknown> => undefined)
}))

vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>
}))
vi.mock('next/navigation', () => ({ useParams: () => ({ meetingId: 'm1' }) }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ orgPath: (p: string) => `/acme${p}`, activeOrg: { id: 'org-1' } })
}))
vi.mock('@/components/console/Shell', () => ({ useCrumbSlot: () => ({ register: () => undefined }) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchMeetingRecording: mocks.fetch,
  fetchMeetingTranscript: mocks.transcript
}))

const { default: MeetingRecordingView, MeetingRecordingBody } = await import('./MeetingRecordingView')
const { ApiError } = await import('@/lib/api')

const recording = (more: Partial<MeetingRecordingDto> = {}): MeetingRecordingDto => ({
  meetingId: 'm1',
  sessionId: 'session-1',
  state: 'ended',
  code: 'abc-defg-hij',
  title: 'Weekly sync',
  endedAt: '2026-12-21T05:40:00.000Z',
  kept: true,
  partial: false,
  files: [
    {
      part: 1,
      bytes: 2_097_152,
      contentType: 'audio/ogg',
      url: 'https://store.example.test/part-1?sig=1',
      expiresAt: '2026-12-21T06:00:00.000Z'
    }
  ],
  ...more
})

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.fetch.mockReset()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('the recording page', () => {
  it('plays and downloads each part, says who invited the bot and that it is kept, and links the notes and the conversation', async () => {
    await act(async () =>
      root.render(
        <MeetingRecordingBody
          recording={recording({ notesArtifactId: 'n1', invitedBy: 'Dana Example' })}
          renewing={false}
          onExpired={() => {}}
        />
      )
    )
    expect(host.querySelector('h1')!.textContent).toBe('Recording of Weekly sync')
    expect(host.textContent).toContain(
      ' · Invited by Dana Example · Kept for as long as the meeting notes exist. · 2.0 MB'
    )
    const audio = host.querySelector('audio')!
    expect(audio.getAttribute('src')).toBe('https://store.example.test/part-1?sig=1')
    expect(host.querySelector('a[download]')!.getAttribute('href')).toBe('https://store.example.test/part-1?sig=1')
    const links = [...host.querySelectorAll('a.lnk')].map((a) => a.getAttribute('href'))
    expect(links).toEqual(['/acme/notes/n1', '/acme/sessions/session-1'])
  })

  it('enlarges with the transcript for whoever may read the notes, and without one for others', async () => {
    mocks.transcript.mockResolvedValue({
      startedAt: '2026-12-21T05:00:00.000Z',
      segments: [{ startMs: 1_000, endMs: 3_000, speaker: 'Ada', text: 'Welcome.' }]
    })
    const show = (more: Partial<MeetingRecordingDto>) =>
      act(async () =>
        root.render(<MeetingRecordingBody recording={recording(more)} renewing={false} onExpired={() => {}} />)
      )
    const click = (label: string) =>
      act(async () => [...document.querySelectorAll<HTMLElement>(`[aria-label="${label}"]`)].at(-1)!.click())
    await show({})
    await click('Enlarge')
    expect(document.querySelector('[role=dialog]')!.textContent).toContain('Weekly sync')
    expect(document.querySelector('[role=dialog] [data-notes-transcript]')).toBeNull()
    expect(mocks.transcript).not.toHaveBeenCalled()
    await click('Close')
    await show({ meetingId: 'm2', notesArtifactId: 'n1' })
    await click('Enlarge')
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(document.querySelector('[role=dialog] [data-notes-transcript]')!.textContent).toContain('Welcome.')
  })

  it('calls a meeting whose notes have no title yet by its code', async () => {
    await act(async () =>
      root.render(
        <MeetingRecordingBody recording={recording({ title: undefined })} renewing={false} onExpired={() => {}} />
      )
    )
    expect(host.querySelector('h1')!.textContent).toBe('Recording of Google Meet abc-defg-hij')
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Enlarge"]')!.click())
    expect(document.querySelector('[role=dialog]')!.getAttribute('aria-label')).toBe('Google Meet abc-defg-hij')
  })

  it('numbers several parts, warns when part is missing, and reads again when a URL lapses', async () => {
    const onExpired = vi.fn()
    const two = recording({
      kept: false,
      partial: true,
      files: [1, 2].map((part) => ({
        part,
        bytes: 1024,
        contentType: 'audio/ogg',
        url: `https://store.example.test/part-${part}`,
        expiresAt: '2026-12-21T06:00:00.000Z'
      }))
    })
    await act(async () => root.render(<MeetingRecordingBody recording={two} renewing={false} onExpired={onExpired} />))
    expect([...host.querySelectorAll('[data-recording-part]')].map((li) => li.textContent)).toEqual([
      expect.stringContaining('Part 1'),
      expect.stringContaining('Part 2')
    ])
    expect(host.textContent).toContain('Part of the recording is missing')
    expect(host.textContent).toContain('Deleted with the meeting')
    expect(host.querySelector('a.lnk[href^="/acme/notes"]')).toBeNull()
    await act(async () => host.querySelector('audio')!.dispatchEvent(new Event('error')))
    expect(onExpired).toHaveBeenCalledTimes(1)
  })

  it('keeps a playing part on its URL through a renewal, and takes the new one at the same place once paused', async () => {
    const at = (url: string) => recording({ files: [{ ...recording().files[0]!, url }] })
    const render = (url: string) =>
      act(async () => root.render(<MeetingRecordingBody recording={at(url)} renewing={false} onExpired={() => {}} />))
    await render('https://store.example.test/part-1?sig=1')
    const audio = host.querySelector('audio')!
    let paused = false
    Object.defineProperty(audio, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(audio, 'currentTime', { configurable: true, writable: true, value: 600 })
    await render('https://store.example.test/part-1?sig=2')
    expect(audio.getAttribute('src')).toBe('https://store.example.test/part-1?sig=1')
    paused = true
    await act(async () => audio.dispatchEvent(new Event('pause')))
    expect(audio.getAttribute('src')).toBe('https://store.example.test/part-1?sig=2')
    audio.currentTime = 0
    await act(async () => audio.dispatchEvent(new Event('loadedmetadata')))
    expect(audio.currentTime).toBe(600)
  })

  it('says a part waits for its sound until it plays', async () => {
    await act(async () =>
      root.render(<MeetingRecordingBody recording={recording()} renewing={false} onExpired={() => {}} />)
    )
    const audio = host.querySelector('audio')!
    let ready = 1
    Object.defineProperty(audio, 'paused', { configurable: true, get: () => false })
    Object.defineProperty(audio, 'readyState', { configurable: true, get: () => ready })
    await act(async () => audio.dispatchEvent(new Event('play')))
    expect(host.querySelector('[data-recording-loading]')?.textContent).toBe('Loading…')
    ready = 4
    await act(async () => audio.dispatchEvent(new Event('playing')))
    expect(host.querySelector('[data-recording-loading]')).toBeNull()
  })

  it('says that a meeting was transcribed only, and nothing about a recording kept or deleted', async () => {
    const none = recording({ record: 'none', files: [] })
    await act(async () => root.render(<MeetingRecordingBody recording={none} renewing={false} onExpired={() => {}} />))
    expect(host.textContent).toContain('This meeting was transcribed only; no audio was saved.')
    expect(host.textContent).not.toMatch(/Kept for as long|Deleted with|No recording/)
  })

  it('goes by what was kept and not by how the meeting started, and says where nothing has audio', async () => {
    const show = (more: Partial<MeetingRecordingDto>) =>
      act(async () =>
        root.render(<MeetingRecordingBody recording={recording(more)} renewing={false} onExpired={() => {}} />)
      )
    await show({ record: 'audio', audioKept: false, files: [] })
    expect(host.textContent).toContain('This meeting was transcribed only; no audio was saved.')
    const file = { ...recording().files[0]!, startMs: 0, endMs: 60_000 }
    const part = { ...file, sound: [{ startMs: 20_000, endMs: 60_000 }] }
    await show({ record: 'none', audioKept: true, files: [part] })
    expect(host.querySelector('[data-stretch="no-sound"]')?.getAttribute('title')).toBe('Audio off 0:00 – 0:20')
    expect(host.textContent).not.toMatch(/Audio was off|has no audio/)
    expect(host.textContent).not.toContain('transcribed only')
    await show({ audioKept: false, files: [{ ...file, sound: [] }] })
    expect(host.textContent).toContain('This recording has no audio.')
    await show({ files: [file] })
    expect(host.querySelector('[data-stretch]')).toBeNull()
    expect(host.textContent).not.toContain('has no audio')
  })

  it.each([
    [404, undefined, 'Recording not found'],
    [410, undefined, 'This recording was deleted'],
    [503, 'MEETINGS_NOT_ENABLED', 'This deployment has no meeting service.']
  ])('shows a %i refusal as a card without a retry', async (status, code, text) => {
    mocks.fetch.mockRejectedValue(new ApiError('refused', status, code))
    await act(async () => root.render(<MeetingRecordingView />))
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(host.querySelector('[data-recording-error]')).not.toBeNull()
    expect(host.textContent).toContain(text)
    expect(host.querySelector('button')).toBeNull()
  })
})
