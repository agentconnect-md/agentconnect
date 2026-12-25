// @vitest-environment happy-dom
// Shared screens above a recording's player (google-meeting-service.md §7.6): what is shown when, the switch, the marks, and a picture that fails.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeetingRecordingDto, MeetingScreenFileDto } from '@/lib/api'

vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-1' } }) }))

const { RecordingPlayer } = await import('./RecordingPlayer')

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
  sound?: { startMs: number; endMs: number }[]
) {
  await act(async () =>
    root.render(
      <RecordingPlayer
        file={{ ...audioFile, ...(sound ? { sound } : {}) }}
        screens={{ partial: false, files }}
        renew={renew}
        label="Recording"
        onLoading={() => undefined}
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
  it("keeps the browser's controls for a part without a shared screen", async () => {
    await render([{ ...SCREENS[0]!, part: 2 }])
    expect(audio.controls).toBe(true)
    expect(host.querySelector('[data-recording-bar]')).toBeNull()
  })

  it('shows the picture inside a share, from the start of its file on the meeting’s clock, and none outside', async () => {
    await render()
    expect(audio.controls).toBe(false)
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

  it('marks when each presenter shared, and goes where the bar is dragged', async () => {
    await render()
    await reach(0)
    const mark = host.querySelector<HTMLElement>('[data-screen-marks="Ada"] span')!
    expect([parseFloat(mark.style.left), parseFloat(mark.style.width)].map(Math.round)).toEqual([8, 33])
    const range = host.querySelector<HTMLInputElement>('input[type=range]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(range, '200')
      range.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(audio.currentTime).toBe(200)
    expect(shown()).toContain('screen-2')
  })

  it('is pale over the stretches without sound, also where no screen was shared', async () => {
    const sound = [
      { startMs: 5_300, endMs: 95_000 },
      { startMs: 275_000, endMs: 365_000 }
    ]
    await render([], undefined, sound)
    expect(audio.controls).toBe(false)
    const pale = [...host.querySelectorAll<HTMLElement>('[data-no-sound]')]
    expect(pale.map((el) => [el.style.left, el.style.width])).toEqual([['25%', '50%']])
    await render([], undefined, [])
    expect(host.querySelector<HTMLElement>('[data-no-sound]')!.style.width).toBe('100%')
  })

  it('enlarges the picture with the bar, and says so when nobody shares', async () => {
    await render()
    await reach(40)
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Enlarge"]')!.click())
    const dialog = document.querySelector('[role=dialog]')!
    expect(dialog.querySelector('video')).not.toBeNull()
    expect(document.querySelectorAll('video')).toHaveLength(1)
    expect(dialog.querySelector('[data-recording-bar]')).not.toBeNull()
    await reach(300)
    expect(dialog.textContent).toContain('Nobody is sharing a screen at this point.')
    await act(async () => dialog.querySelector<HTMLElement>('[aria-label="Close"]')!.click())
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })

  it('fills a phone with the picture, where a tap hides the controls and close stays', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ matches: query.includes('768') }) as MediaQueryList)
    await render()
    await reach(120)
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Enlarge"]')!.click())
    vi.restoreAllMocks()
    const dialog = document.querySelector('[role=dialog]')!
    expect(dialog.querySelector('[data-full-picture] video')).not.toBeNull()
    expect(document.querySelectorAll('video')).toHaveLength(1)
    expect(dialog.querySelectorAll('[role=radio]')).toHaveLength(2)
    await act(async () => dialog.querySelector('video')!.click())
    expect(dialog.querySelector('[data-recording-bar], [role=radio]')).toBeNull()
    await act(async () => dialog.querySelector('video')!.click())
    expect(dialog.querySelector('[data-recording-bar]')).not.toBeNull()
    await act(async () => dialog.querySelector<HTMLElement>('[aria-label="Close"]')!.click())
    expect(document.querySelector('[role=dialog]')).toBeNull()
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
