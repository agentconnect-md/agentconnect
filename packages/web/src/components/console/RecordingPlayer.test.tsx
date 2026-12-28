// @vitest-environment happy-dom
// Shared screens above a recording's player (google-meeting-service.md §7.6): what is shown when, the switch, the marks, and a picture that fails.
import { act, type ComponentProps, useMemo, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotesTranscriptRead } from './notes/NotesTranscript'
import type { RecordingHandle } from './RecordingAudio'
import type { MeetingRecordingDto, MeetingScreenFileDto } from '@/lib/api'

vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-1' } }) }))

const { RecordingPlayer } = await import('./RecordingPlayer')
const { EnlargedLayer, useEnlargedRecording } = await import('./RecordingEnlarged')

/** A page with one player and the enlarged view. */
function Player({
  transcript,
  ...props
}: Omit<ComponentProps<typeof RecordingPlayer>, 'enlarged' | 'ref'> & { transcript?: NotesTranscriptRead }) {
  const player = useRef<RecordingHandle>(null)
  const files = useMemo(() => [props.file], [props.file])
  const enlarged = useEnlargedRecording({
    files,
    title: 'Weekly sync',
    transcript,
    player: () => player.current ?? undefined
  })
  return (
    <>
      <RecordingPlayer {...props} ref={player} enlarged={enlarged} />
      <EnlargedLayer view={enlarged} />
    </>
  )
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const expiresAt = '2026-12-21T06:00:00.000Z'
const audioFile = {
  part: 1,
  startMs: 5_000,
  endMs: 365_000,
  contentType: 'audio/ogg',
  bytes: 1,
  url: 'https://store.example.test/part-1?sig=1',
  expiresAt
}
const screen = (share: number, presenter: string, from: number, to: number, sig = 1): MeetingScreenFileDto => ({
  part: 1,
  share,
  presenter,
  startMs: from * 1000,
  endMs: to * 1000,
  contentType: 'video/webm',
  bytes: 1,
  url: `https://store.example.test/screen-${share}?sig=${sig}`,
  expiresAt
})
const SCREENS = [screen(1, 'Ada', 35, 155), screen(2, 'Grace', 113, 245)]

let host: HTMLDivElement
let root: Root
let audio: HTMLAudioElement

async function render(
  files = SCREENS,
  renew: () => Promise<MeetingRecordingDto | undefined> = async () => undefined,
  sound?: { startMs: number; endMs: number }[],
  transcript?: NotesTranscriptRead
) {
  await act(async () =>
    root.render(
      <Player
        file={{ ...audioFile, ...(sound ? { sound } : {}) }}
        screens={{ partial: false, files }}
        renew={renew}
        label="Recording"
        onLoading={() => undefined}
        transcript={transcript}
      />
    )
  )
  audio = host.querySelector('audio')!
  Object.defineProperty(audio, 'readyState', { configurable: true, get: () => 4 })
  Object.defineProperty(audio, 'duration', { configurable: true, get: () => 360 })
  Object.defineProperty(audio, 'currentTime', { configurable: true, writable: true, value: 0 })
}
/** The sound comes to this second of its file. */
const reach = (second: number) =>
  act(async () => {
    audio.currentTime = second
    audio.dispatchEvent(new Event('timeupdate'))
  })
const shown = () => document.querySelector('[data-shared-screen] video')?.getAttribute('src') ?? null
const time = () => host.querySelector('[data-recording-time]')!.textContent
/** Each stretch on the bar: its kind, its place and its tooltip. */
const stretches = () =>
  [...host.querySelectorAll<HTMLElement>('[data-stretch]')].map((el) => [
    el.dataset.stretch,
    `${Math.round(parseFloat(el.style.left))}%`,
    `${Math.round(parseFloat(el.style.width))}%`,
    el.title
  ])
const drag = (to: string) =>
  act(async () => {
    const range = host.querySelector<HTMLInputElement>('[aria-label="Playback position"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(range, to)
    range.dispatchEvent(new Event('input', { bubbles: true }))
  })
const radios = () => [...document.querySelectorAll<HTMLElement>('[role=radio]')]

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('shared screens above the player', () => {
  it('has the same bar for a recording from before the audio switch, whose length may come with the file', async () => {
    const { startMs: _, endMs: __, ...old } = audioFile
    await act(async () => root.render(<Player file={old} renew={async () => undefined} label="Recording" />))
    audio = host.querySelector('audio')!
    expect(audio.controls).toBe(false)
    expect(time()).toBe('0:00 / 0:00')
    expect(host.querySelector('[data-stretch]')).toBeNull()
    Object.defineProperty(audio, 'currentTime', { configurable: true, writable: true, value: 0 })
    Object.defineProperty(audio, 'duration', { configurable: true, get: () => 90.4 })
    await act(async () => audio.dispatchEvent(new Event('durationchange')))
    expect(time()).toBe('0:00 / 1:30')
    await drag('45')
    expect([audio.currentTime, time()]).toEqual([45, '0:45 / 1:30'])
    expect(host.querySelector('[aria-label="Download audio"]')!.getAttribute('href')).toBe(audioFile.url)
  })

  it('shows the picture inside a share, from the start of its file on the meeting’s clock, and none outside', async () => {
    await render()
    await reach(29)
    expect(shown()).toBeNull()
    await reach(40)
    expect(shown()).toContain('screen-1')
    expect(host.textContent).toContain("Ada's screen")
    expect(radios()).toEqual([])
    const video = host.querySelector('video')!
    expect(video.muted).toBe(true)
    await reach(241)
    expect(shown()).toBeNull()
  })

  it('shows the last to start of two, and keeps a choice until that share ends', async () => {
    await render()
    await reach(120)
    expect(shown()).toContain('screen-2')
    expect(radios().map((r) => [r.textContent, r.getAttribute('aria-label')])).toEqual([
      ['Ada', "Ada's screen"],
      ['Grace', "Grace's screen"]
    ])
    await act(async () => radios()[0]!.click())
    expect(shown()).toContain('screen-1')
    await reach(140)
    expect(shown()).toContain('screen-1')
    await reach(151)
    expect(shown()).toContain('screen-2')
    await reach(120)
    expect(shown()).toContain('screen-2')
  })

  it('marks shares that overlap as one stretch, and goes where the bar is dragged', async () => {
    await render()
    await reach(0)
    expect(stretches()).toEqual([['screen', '8%', '58%', 'Shared screen 0:30 – 4:00']])
    await drag('200')
    expect(audio.currentTime).toBe(200)
    expect(shown()).toContain('screen-2')
  })

  it('is dashed where audio was off, also within a share, and says all of it to a screen reader', async () => {
    const sound = [
      { startMs: 5_300, endMs: 95_000 },
      { startMs: 275_000, endMs: 365_000 }
    ]
    await render([], undefined, sound)
    expect(stretches()).toEqual([['no-sound', '25%', '50%', 'Audio off 1:30 – 4:30']])
    await render([screen(1, 'Ada', 185, 365)], undefined, sound)
    expect(stretches().slice(1)).toEqual([
      ['screen', '50%', '50%', 'Shared screen 3:00 – 6:00'],
      ['screen-no-sound', '50%', '25%', 'Shared screen 3:00 – 6:00\nAudio off 1:30 – 4:30']
    ])
    expect([...host.querySelectorAll('ul.sr-only li')].map((li) => li.textContent)).toEqual([
      'Audio off 1:30 – 4:30',
      'Shared screen 3:00 – 6:00'
    ])
    await render([], undefined, [])
    expect(stretches()).toEqual([['no-sound', '0%', '100%', 'Audio off 0:00 – 6:00']])
  })

  it('opens the tooltip of the stretch under the pointer, and closes it beside one', async () => {
    await render()
    const mark = host.querySelector('[data-stretch]')!
    vi.spyOn(mark, 'getBoundingClientRect').mockReturnValue({ left: 50, right: 90 } as DOMRect)
    const over = vi.fn((event: Event) => event.target)
    document.addEventListener('pointerover', over)
    const range = host.querySelector('input[type=range][max="360"]')!
    const point = (clientX: number) =>
      act(
        async () =>
          void range.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX }))
      )
    await point(60)
    await point(100)
    document.removeEventListener('pointerover', over)
    expect(over.mock.results.map((r) => r.value)).toEqual([mark, range])
  })

  it('still offers the download when the sound cannot be played', async () => {
    await render()
    await act(async () => audio.dispatchEvent(new Event('error')))
    expect(host.querySelector('[role=alert]')?.textContent).toContain("Couldn't play the recording.")
    expect(host.querySelector('[data-recording-bar]')).toBeNull()
    expect(host.querySelector('[aria-label="Download audio"]')).not.toBeNull()
  })

  describe('enlarged', () => {
    const line = (startMs: number, endMs: number, speaker: string | undefined, text: string, chat = false) => ({
      startMs,
      endMs,
      text,
      ...(speaker ? { speaker } : {}),
      ...(chat ? { chat } : {})
    })
    const TRANSCRIPT = {
      file: {
        data: {
          startedAt: '2026-12-01T10:00:00.000Z',
          segments: [
            line(10_000, 14_000, 'ada', 'The plan is on my screen.'),
            line(300_000, 304_000, 'Grace', 'Friday is fine.'),
            line(305_000, 305_000, 'Helper', 'Noted.', true),
            line(320_000, 324_000, undefined, 'Goodbye.')
          ]
        }
      },
      read: { size: 0 },
      paged: false
    } as unknown as NotesTranscriptRead
    const dialog = () => document.querySelector<HTMLElement>('[role=dialog]')
    const inside = (name: string) => dialog()!.querySelector<HTMLElement>(`[aria-label="${name}"]`)
    const click = (el: HTMLElement) => act(async () => el.click())
    const enlarge = () => click(host.querySelector<HTMLElement>('[aria-label="Enlarge"]')!)
    const lines = () => [...dialog()!.querySelectorAll<HTMLElement>('[data-transcript-segment]')]
    const speaker = () => dialog()!.querySelector('[data-recording-speaker]')
    let layer: Element | null

    beforeEach(() => {
      layer = null
      Object.defineProperties(document, {
        fullscreenEnabled: { configurable: true, value: true },
        fullscreenElement: { configurable: true, get: () => layer },
        exitFullscreen: { configurable: true, value: async () => enter(null) }
      })
      HTMLElement.prototype.requestFullscreen = async function (this: HTMLElement) {
        enter(this)
      }
    })
    const enter = (el: Element | null) => {
      layer = el
      document.dispatchEvent(new Event('fullscreenchange'))
    }

    it('fills the window with the picture, the meeting, who shares and one row of controls', async () => {
      await render()
      await reach(120)
      await enlarge()
      expect(dialog()!.textContent).toContain('Weekly sync')
      expect(document.querySelectorAll('video')).toHaveLength(1)
      expect(dialog()!.querySelector('video')).not.toBeNull()
      expect(dialog()!.querySelectorAll('[role=radio]')).toHaveLength(2)
      expect(inside('Download video')).not.toBeNull()
      expect(inside('Download audio')).not.toBeNull()
      expect(inside('Enlarge')).toBeNull()
      await click(inside('Close')!)
      expect(dialog()).toBeNull()
      expect(host.querySelector('video')).not.toBeNull()
    })

    it('shows who speaks where no screen is shared, and the meeting where that is not known', async () => {
      await render(SCREENS, undefined, undefined, TRANSCRIPT)
      await enlarge()
      expect([speaker()!.textContent, inside('Download video')]).toEqual(['Weekly sync', null])
      await reach(20)
      expect(speaker()!.textContent).toBe('AadaThe plan is on my screen.')
      await reach(40)
      expect(speaker()).toBeNull()
      // A chat message is not said by anyone.
      await reach(301)
      expect(speaker()!.textContent).toBe('GGraceFriday is fine.')
      await reach(318)
      expect(speaker()!.textContent).toBe('Goodbye.')
    })

    it('opens for sound alone, without the button for a transcript there is none of', async () => {
      await render([], undefined, [])
      await enlarge()
      expect(speaker()!.textContent).toBe('Weekly sync')
      expect(inside('Transcript')).toBeNull()
    })

    it('marks the line that is played, goes to one that is clicked, and says where audio was off', async () => {
      await render([], undefined, [{ startMs: 5_000, endMs: 200_000 }], TRANSCRIPT)
      await enlarge()
      await reach(6)
      const marked = () => lines().map((el) => el.hasAttribute('data-transcript-playing'))
      expect(marked()).toEqual([true, false, false, false])
      expect(lines().map((el) => el.querySelector('[data-transcript-no-audio]') !== null)).toEqual([
        false,
        true,
        false,
        true
      ])
      const play = vi.spyOn(audio, 'play')
      await click(lines()[1]!)
      await reach(audio.currentTime)
      expect(audio.currentTime).toBe(294.7)
      expect(marked()).toEqual([false, true, false, false])
      expect(play).not.toHaveBeenCalled()
      await click(inside('Hide transcript')!)
      expect(lines()).toEqual([])
      await click(inside('Close')!)
      await enlarge()
      expect(lines()).toEqual([])
      await click(inside('Transcript')!)
      expect(lines()).toHaveLength(4)
    })

    it('follows the played line until the reader scrolls, and again after a click', async () => {
      await render([], undefined, undefined, TRANSCRIPT)
      await enlarge()
      const list = lines()[0]!.closest<HTMLElement>('.overflow-y-auto')!
      const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect
      vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(rect(0, 100))
      lines().forEach((el, i) =>
        vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => rect(i * 200 - list.scrollTop, i * 200 + 50))
      )
      await reach(300)
      expect(list.scrollTop).toBe(200)
      await act(async () => {
        list.scrollTop = 20
        list.dispatchEvent(new Event('scroll'))
      })
      await reach(316)
      expect(list.scrollTop).toBe(20)
      await click(lines()[1]!)
      await reach(audio.currentTime)
      expect(list.scrollTop).not.toBe(20)
    })

    it('goes to the browser’s full screen and back by Escape, and hides its bars while it plays untouched', async () => {
      await render()
      await reach(40)
      await enlarge()
      vi.useFakeTimers()
      await click(inside('Full screen')!)
      expect(layer).toBe(dialog())
      const idle = () => dialog()!.querySelector('[data-recording-idle]') !== null
      const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms))
      await wait(5_000)
      expect(idle()).toBe(false)
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => false })
      await act(async () => audio.dispatchEvent(new Event('playing')))
      await wait(2_900)
      expect(idle()).toBe(false)
      await wait(200)
      expect(idle()).toBe(true)
      await act(async () => dialog()!.dispatchEvent(new Event('pointermove', { bubbles: true })))
      expect(idle()).toBe(false)
      vi.useRealTimers()
      const escape = () =>
        act(async () => dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      await escape()
      expect([layer, dialog() !== null]).toEqual([null, true])
      await escape()
      expect(dialog()).toBeNull()
    })

    it('has no button for full screen where the browser has none', async () => {
      Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: undefined })
      await render()
      await enlarge()
      expect(inside('Full screen')).toBeNull()
    })

    it('fills a phone, where a tap hides the controls and close stays', async () => {
      vi.spyOn(window, 'matchMedia').mockImplementation(
        (query) => ({ matches: query.includes('768') }) as MediaQueryList
      )
      await render(SCREENS, undefined, undefined, TRANSCRIPT)
      await reach(120)
      await enlarge()
      vi.restoreAllMocks()
      expect(dialog()!.querySelector('[data-full-picture] video')).not.toBeNull()
      expect(document.querySelectorAll('video')).toHaveLength(1)
      expect(dialog()!.querySelectorAll('[role=radio]')).toHaveLength(2)
      expect(lines()).toEqual([])
      await click(dialog()!.querySelector('video')!)
      expect(dialog()!.querySelector('[data-recording-bar], [role=radio]')).toBeNull()
      await click(dialog()!.querySelector('video')!)
      expect(dialog()!.querySelector('[data-recording-bar]')).not.toBeNull()
      await reach(296)
      expect(speaker()!.textContent).toContain('Friday is fine.')
      await click(inside('Close')!)
      expect(dialog()).toBeNull()
    })
  })

  it('sets the speed, also for a file fetched again, and the volume', async () => {
    await render()
    const set = async (el: HTMLSelectElement | HTMLInputElement, value: string) => {
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      await act(async () => {
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
        el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
        audio.dispatchEvent(new Event('ratechange'))
        audio.dispatchEvent(new Event('volumechange'))
      })
    }
    const speed = host.querySelector<HTMLSelectElement>('[aria-label="Playback speed"]')!
    const volume = host.querySelector<HTMLInputElement>('[aria-label="Volume"]')!
    await set(speed, '1.5')
    expect([audio.playbackRate, audio.defaultPlaybackRate, speed.value]).toEqual([1.5, 1.5, '1.5'])
    await set(volume, '0.4')
    expect([audio.volume, audio.muted]).toEqual([0.4, false])
    await set(volume, '0')
    expect([audio.muted, volume.value]).toEqual([true, '0'])
    await act(async () => {
      host.querySelector<HTMLElement>('[aria-label="Unmute"]')!.click()
      audio.dispatchEvent(new Event('volumechange'))
    })
    expect([audio.muted, volume.value]).toEqual([false, '0.4'])
  })

  it('asks for a fresh URL once when a picture fails, then says so, offers a retry and leaves the sound alone', async () => {
    const renew = vi.fn(async () => ({ screens: { partial: false, files: SCREENS } }) as unknown as MeetingRecordingDto)
    await render(SCREENS, renew)
    const pause = vi.spyOn(audio, 'pause')
    await reach(40)
    await act(async () => host.querySelector('video')!.dispatchEvent(new Event('error')))
    expect(renew).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[role=alert]')?.textContent).toContain("Couldn't play the shared screen recording.")
    expect(host.querySelector('[aria-label="Download video"]')!.getAttribute('href')).toContain('screen-1')
    renew.mockResolvedValue({
      screens: { partial: false, files: [screen(1, 'Ada', 35, 155, 2)] }
    } as unknown as MeetingRecordingDto)
    await act(async () => host.querySelector<HTMLElement>('[role=alert] button')!.click())
    expect(shown()).toContain('screen-1?sig=2')
    expect(host.querySelector('[role=alert]')).toBeNull()
    expect(pause).not.toHaveBeenCalled()
  })
})
