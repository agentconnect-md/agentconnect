// @vitest-environment happy-dom
import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceInput, type VoiceEnv, type VoiceRecorder } from '@/lib/use-voice-input'
import type { VoiceClip, VoiceOutcome } from '@/lib/webchat-voice'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  daemonFeatures: [] as string[],
  relayFeatures: undefined as string[] | undefined,
  keys: undefined as unknown,
  swrKeys: [] as unknown[],
  org: { id: 'o1' } as Record<string, unknown>,
  transcribe: vi.fn()
}))

vi.mock('swr', () => ({
  default: (key: unknown) => {
    mocks.swrKeys.push(key)
    return { data: key ? mocks.keys : undefined }
  }
}))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: mocks.org }) }))
vi.mock('@/components/console/PlaygroundProvider', () => ({
  usePlayground: () => ({ getPgRelayFeatures: () => mocks.relayFeatures, pgTranscribe: mocks.transcribe })
}))

const { VoiceInputButton, VoiceInputMessage, VoiceWaveform } = await import('./VoiceInputButton')

class FakeRecorder implements VoiceRecorder {
  mimeType = 'audio/webm;codecs=opus'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  start(): void {}
  stop(): void {
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])]) })
      this.onstop?.()
    })
  }
}

const track = { stop: vi.fn() }
const noticeSeen = { value: true }
// What the recorder asked to be told when the page hides.
const page = { hide: (): void => undefined }
const env: VoiceEnv = {
  flight: { current: Promise.resolve() },
  getStream: async () => ({ getTracks: () => [track] }),
  recorder: () => new FakeRecorder(),
  // Always above the threshold, so the segment in progress holds speech.
  meter: () => ({ attach: () => undefined, level: () => 1, close: () => undefined }),
  hidden: () => false,
  onHidden: (listener) => {
    page.hide = listener
    return () => undefined
  },
  noticeSeen: () => noticeSeen.value,
  markNoticeSeen: () => (noticeSeen.value = true)
}

const VOICE = 'webchat-voice-v1'
const OPENAI = [{ provider: 'openai', configured: true }]
const browser = { isSecureContext: true, MediaRecorder: { isTypeSupported: () => true } }

let host: HTMLDivElement
let root: Root
let voice: VoiceInput
let box: HTMLTextAreaElement
// An unavailable answer is remembered for its conversation as long as the page lives, so each test takes its own.
let session = 's0'
const boxRef = createRef<HTMLTextAreaElement | null>()
const setDraft = vi.fn((text: string) => {
  box.value = text
})

const settle = (ms = 60) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))))
const button = () => host.querySelector<HTMLButtonElement>('button[data-voice-input]')
const message = () => host.querySelector('[data-voice-message]')!
const wave = () => host.querySelector<HTMLElement>('[data-voice-wave]')
const bars = () => [...wave()!.querySelectorAll<HTMLElement>('[data-voice-bars] > span')]
const stop = () => host.querySelector<HTMLButtonElement>('button[data-voice-stop]')
const lastBar = () => bars().at(-1)!.style.height
const byText = (text: string) =>
  [...host.querySelectorAll('button')].find((candidate) => candidate.textContent === text)

async function render(scope = 'draft-1') {
  await act(async () =>
    root.render(
      <>
        <VoiceInputMessage voice={voice} textareaRef={boxRef} />
        <VoiceWaveform voice={voice} textareaRef={boxRef} />
        <VoiceInputButton
          voice={voice}
          sessionId={session}
          daemonFeatures={mocks.daemonFeatures}
          scope={scope}
          textareaRef={boxRef}
          setDraft={setDraft}
        />
      </>
    )
  )
}

/** A recording with speech in it, stopped: one clip is on its way. */
async function dictate(answer: VoiceOutcome | Promise<VoiceOutcome>) {
  mocks.transcribe.mockReturnValue(answer)
  await render()
  await act(async () => button()!.click())
  await settle()
  await act(async () => button()!.click())
  await settle()
}

beforeEach(() => {
  window.__AC_ENV = { FEATURE_FLAGS: 'voice-input' }
  mocks.daemonFeatures = [VOICE]
  mocks.relayFeatures = [VOICE]
  mocks.keys = OPENAI
  mocks.swrKeys = []
  mocks.org = { id: 'o1' }
  noticeSeen.value = true
  session = `s${Number(session.slice(1)) + 1}`
  Object.assign(globalThis, browser)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => undefined } })
  voice = new VoiceInput(env)
  host = document.createElement('div')
  box = document.createElement('textarea')
  document.body.append(host, box)
  boxRef.current = box
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  box.remove()
  vi.clearAllMocks()
  delete window.__AC_ENV
})

describe('where the microphone shows', () => {
  it('shows one toggle with a fixed name when everything allows it', async () => {
    await render()
    expect(button()?.getAttribute('aria-label')).toBe('Voice input')
    expect(button()?.getAttribute('aria-pressed')).toBe('false')
  })

  it.each([
    ['the deployment does not offer voice input', () => (window.__AC_ENV = { FEATURE_FLAGS: 'meetings' })],
    ['the daemon does not serve voice input', () => (mocks.daemonFeatures = [])],
    ['the relay does not offer it', () => (mocks.relayFeatures = [])],
    ['the conversation has no ready webchat socket', () => (mocks.relayFeatures = undefined)],
    ['the organization has no openai key', () => (mocks.keys = [{ provider: 'openai', configured: false }])],
    ['the organization turned voice input off', () => (mocks.org = { id: 'o1', voiceInputSecondsPerHour: 0 })],
    ['the page is not a secure context', () => Object.assign(globalThis, { isSecureContext: false })]
  ])('is absent when %s', async (_name, change) => {
    change()
    await render()
    expect(button()).toBeNull()
  })

  it('asks for the provider keys only where the daemon and the relay serve voice input', async () => {
    mocks.daemonFeatures = []
    await render()
    expect(mocks.swrKeys.every((key) => key === null)).toBe(true)
  })

  it('does not ask for the provider keys where the deployment does not offer voice input', async () => {
    delete window.__AC_ENV
    await render()
    expect(mocks.swrKeys.every((key) => key === null)).toBe(true)
  })
})

describe('the waveform', () => {
  it('is absent until a recording opens, draws the level while it runs and stays still once it stops', async () => {
    let answer!: (outcome: VoiceOutcome) => void
    mocks.transcribe.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await render()
    expect(wave()).toBeNull()
    await act(async () => button()!.click())
    await settle(200)
    expect(wave()?.getAttribute('data-voice-wave')).toBe('recording')
    expect(wave()!.querySelector('[data-voice-bars]')?.getAttribute('aria-hidden')).toBe('true')
    expect(stop()?.getAttribute('aria-label')).toBe('Stop recording')
    expect(bars()).toHaveLength(30)
    expect(lastBar()).toBe('16px')
    expect(bars().at(-1)!.hasAttribute('data-on')).toBe(true)
    expect(bars()[0]!.style.height).toBe('2px')
    expect(bars()[0]!.hasAttribute('data-on')).toBe(false)
    expect(wave()!.textContent).toBe('0:00')

    await act(async () => button()!.click())
    await settle()
    expect(wave()?.getAttribute('data-voice-wave')).toBe('finishing')
    expect(lastBar()).toBe('16px')
    expect(bars().some((bar) => bar.hasAttribute('data-on'))).toBe(false)
    expect(stop()).toBeNull()
    expect(wave()!.textContent).toBe('0:00')

    await act(async () => answer({ ok: true, text: 'on Friday' }))
    await settle()
    expect(wave()).toBeNull()
  })

  it('stops from the capsule as the button does, and returns focus to the draft', async () => {
    mocks.transcribe.mockReturnValue({ ok: true, text: 'on Friday' })
    await render()
    await act(async () => button()!.click())
    await settle()
    expect(button()?.getAttribute('aria-pressed')).toBe('true')
    await act(async () => stop()!.click())
    await settle()
    expect(button()?.getAttribute('aria-pressed')).toBe('false')
    expect(setDraft).toHaveBeenCalledWith('on Friday')
    expect(document.activeElement).toBe(box)
    expect(track.stop).toHaveBeenCalled()
  })

  it('does not move for a person who asked for less motion', async () => {
    const matchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({ matches: query.includes('reduce') })) as typeof window.matchMedia
    await render()
    await act(async () => button()!.click())
    await settle(200)
    expect(wave()?.getAttribute('data-voice-wave')).toBe('recording')
    expect(lastBar()).toBe('2px')
    window.matchMedia = matchMedia
  })
})

describe('a recording', () => {
  it('shows the notice before the first one and records once it is accepted', async () => {
    noticeSeen.value = false
    await render()
    await act(async () => button()!.click())
    expect(message().textContent).toContain('AgentConnect does not keep it')
    expect(button()?.getAttribute('aria-pressed')).toBe('false')
    await act(async () => byText('Start recording')!.click())
    await settle()
    expect(button()?.getAttribute('aria-pressed')).toBe('true')
    expect(button()?.getAttribute('aria-label')).toBe('Voice input')
    expect(button()!.parentElement!.querySelector('[role="status"]')?.textContent).toBe('Recording.')
    expect(host.textContent).toContain('0:00')
  })

  it('inserts the phrase at the caret through the draft setter and returns focus on Stop', async () => {
    box.value = 'ship it'
    box.setSelectionRange(7, 7)
    await dictate({ ok: true, text: 'on Friday' })
    expect(mocks.transcribe).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ mimeType: 'audio/webm' }),
      expect.any(AbortSignal)
    )
    expect((mocks.transcribe.mock.calls[0]![1] as VoiceClip).data).toBe(btoa('\u0001\u0002\u0003'))
    expect(setDraft).toHaveBeenCalledWith('ship it on Friday')
    expect(document.activeElement).toBe(box)
    expect(button()?.getAttribute('aria-pressed')).toBe('false')
    expect(track.stop).toHaveBeenCalled()
  })

  it('leaves an input method its Escape, and marks its own handled', async () => {
    let answer!: (outcome: VoiceOutcome) => void
    await dictate(new Promise((resolve) => (answer = resolve)))
    expect(button()?.getAttribute('data-voice-input')).toBe('finishing')
    // The candidate window closes on this one; the phrases on their way are not ours to drop.
    await act(
      async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true }))
    )
    expect(button()?.getAttribute('data-voice-input')).toBe('finishing')
    const press = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    await act(async () => void document.dispatchEvent(press))
    expect(button()?.getAttribute('data-voice-input')).toBe('idle')
    expect(press.defaultPrevented).toBe(true)
    await act(async () => answer({ ok: true, text: 'late' }))
    await settle()
  })

  it('gives Escape to the composer that holds the microphone before one that is only finishing', async () => {
    let answer!: (outcome: VoiceOutcome) => void
    mocks.transcribe.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const thread = new VoiceInput(env)
    const props = { sessionId: session, daemonFeatures: mocks.daemonFeatures, textareaRef: boxRef, setDraft }
    // The conversation's composer mounts first, so its Escape listener runs first.
    await act(async () =>
      root.render(
        <>
          <span data-composer="conversation">
            <VoiceInputButton voice={voice} scope="draft-1" {...props} />
          </span>
          <span data-composer="thread">
            <VoiceInputButton voice={thread} scope="thread-1" {...props} />
          </span>
        </>
      )
    )
    const toggle = (composer: string) =>
      host.querySelector<HTMLButtonElement>(`[data-composer="${composer}"] button[data-voice-input]`)!
    await act(async () => toggle('conversation').click())
    await settle()
    // Starting in the thread ends the conversation's recording as Stop does: its phrase is still on its way.
    await act(async () => toggle('thread').click())
    await settle()
    expect(voice.getSnapshot().state).toBe('finishing')
    expect(thread.getSnapshot().state).toBe('recording')
    track.stop.mockClear()

    await act(
      async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    )
    expect(thread.getSnapshot().state).toBe('idle')
    expect(track.stop).toHaveBeenCalled()
    expect(voice.getSnapshot().state).toBe('finishing')
    await act(async () => answer({ ok: true, text: 'kept' }))
    await settle()
    expect(setDraft).toHaveBeenCalledWith('kept')

    thread.reset()
  })

  it('discards what is not text yet from the capsule once the recording has stopped', async () => {
    let answer!: (outcome: VoiceOutcome) => void
    await dictate(new Promise((resolve) => (answer = resolve)))
    const discard = host.querySelector<HTMLButtonElement>('button[data-voice-discard]')!
    expect(discard.getAttribute('aria-label')).toBe('Discard what is not text yet')
    await act(async () => discard.click())
    expect(button()?.getAttribute('data-voice-input')).toBe('idle')
    expect(wave()).toBeNull()
    expect(document.activeElement).toBe(box)
    await act(async () => answer({ ok: true, text: 'late' }))
    await settle()
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('closes a failure from the capsule, and its held audio goes with it', async () => {
    await dictate({ ok: false, reason: 'failed' })
    expect(byText('Retry')).not.toBeUndefined()
    await act(async () => host.querySelector<HTMLButtonElement>('button[data-voice-dismiss]')!.click())
    expect(message().textContent).toBe('')
    expect(byText('Retry')).toBeUndefined()
    expect(voice.getSnapshot()).toMatchObject({ state: 'idle', retry: false })
    expect(document.activeElement).toBe(box)
  })

  it('closes a failure that offers no Retry', async () => {
    await dictate({ ok: false, reason: 'unavailable' })
    expect(button()).toBeNull()
    expect(message().textContent).toContain('isn’t available for this organization')
    await act(async () => host.querySelector<HTMLButtonElement>('button[data-voice-dismiss]')!.click())
    expect(message().textContent).toBe('')
  })

  it('ends the recording as Stop does when its composer is no longer drawn', async () => {
    const observers: Array<() => void> = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly changed: () => void) {}
        observe(): void {
          observers.push(this.changed)
        }
        disconnect(): void {}
      }
    )
    let rects = 1
    box.getClientRects = () => ({ length: rects }) as DOMRectList
    try {
      mocks.transcribe.mockReturnValue({ ok: true, text: 'on Friday' })
      await render()
      await act(async () => button()!.click())
      await settle()
      expect(button()?.getAttribute('aria-pressed')).toBe('true')
      // The file viewer took the pane, or another dock tab came forward.
      rects = 0
      await act(async () => observers.forEach((changed) => changed()))
      await settle()
      expect(button()?.getAttribute('aria-pressed')).toBe('false')
      expect(track.stop).toHaveBeenCalled()
      expect(setDraft).toHaveBeenCalledWith('on Friday')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('ends the recording as Stop does when its composer turns unusable', async () => {
    mocks.transcribe.mockReturnValue({ ok: true, text: 'on Friday' })
    const draw = (disabled: boolean) =>
      act(async () =>
        root.render(
          <VoiceInputButton
            voice={voice}
            sessionId={session}
            daemonFeatures={mocks.daemonFeatures}
            scope="draft-1"
            textareaRef={boxRef}
            setDraft={setDraft}
            disabled={disabled}
          />
        )
      )
    await draw(false)
    await act(async () => button()!.click())
    await settle()
    expect(voice.getSnapshot().state).toBe('recording')
    await draw(true)
    await settle()
    expect(voice.getSnapshot().state).toBe('idle')
    expect(setDraft).toHaveBeenCalledWith('on Friday')
  })

  it('gives the draft focus when the notice is answered', async () => {
    noticeSeen.value = false
    await render()
    await act(async () => button()!.click())
    byText('Cancel')!.focus()
    await act(async () => byText('Cancel')!.click())
    expect(document.activeElement).toBe(box)
  })

  it('discards what is not text yet on Escape', async () => {
    let answer!: (outcome: VoiceOutcome) => void
    await dictate(new Promise((resolve) => (answer = resolve)))
    expect(button()?.getAttribute('data-voice-input')).toBe('finishing')
    expect(button()?.disabled).toBe(true)
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(button()?.getAttribute('data-voice-input')).toBe('idle')
    await act(async () => answer({ ok: true, text: 'late' }))
    await settle()
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('offers Retry for a failed phrase and sends it again', async () => {
    await dictate({ ok: false, reason: 'failed' })
    expect(message().textContent).toContain('Transcription failed')
    mocks.transcribe.mockReturnValue({ ok: true, text: 'second try' })
    await act(async () => byText('Retry')!.click())
    await settle()
    expect(mocks.transcribe).toHaveBeenCalledTimes(2)
    expect(setDraft).toHaveBeenCalledWith('second try')
    expect(byText('Retry')).toBeUndefined()
  })

  it('says why a recording did not go on above the composer, until the user types', async () => {
    let give!: (stream: { getTracks: () => (typeof track)[] }) => void
    env.getStream = () => new Promise((resolve) => (give = resolve))
    await render()
    await act(async () => button()!.click())
    // The page is hidden while the browser's prompt is open.
    await act(async () => page.hide())
    await act(async () => give({ getTracks: () => [track] }))
    await settle()
    env.getStream = async () => ({ getTracks: () => [track] })
    expect(wave()).toBeNull()
    expect(message().querySelector('[role="status"]')?.textContent).toBe(
      'Recording did not start because the page was hidden.'
    )
    expect(message().querySelector('[aria-hidden="true"]')?.textContent).toBe(
      'Recording did not start because the page was hidden.'
    )
    await act(async () => void document.dispatchEvent(new Event('input')))
    expect(message().textContent).toBe('')
  })

  it('says the limit lifts within the hour and offers no Retry', async () => {
    await dictate({ ok: false, reason: 'limited' })
    expect(message().textContent).toContain('lifts within the hour')
    expect(byText('Retry')).toBeUndefined()
    expect(button()).not.toBeNull()
  })

  it('says why and goes away when the answer is unavailable', async () => {
    await dictate({ ok: false, reason: 'unavailable' })
    expect(message().textContent).toContain('isn’t available for this organization')
    expect(button()).toBeNull()
    // Another conversation's button is not touched.
    session = 'elsewhere'
    await render()
    expect(button()).not.toBeNull()
  })

  it('withdraws Retry when the draft it was dictated into is replaced', async () => {
    await dictate({ ok: false, reason: 'failed' })
    expect(byText('Retry')).toBeDefined()
    await render('draft-2')
    expect(byText('Retry')).toBeUndefined()
    expect(voice.getSnapshot()).toMatchObject({ state: 'idle', pending: 0 })
  })

  it('releases the microphone when the composer goes away mid-recording', async () => {
    await render()
    await act(async () => button()!.click())
    await settle()
    expect(voice.getSnapshot().state).toBe('recording')
    track.stop.mockClear()
    act(() => root.unmount())
    expect(track.stop).toHaveBeenCalled()
    root = createRoot(host)
  })
})

it('keeps two phrases at the insertion point before the next animation frame', async () => {
  const bind = vi.spyOn(voice, 'bind')
  await render()
  const paints: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => paints.push(cb))
  try {
    box.value = 'left right'
    box.setSelectionRange(4, 4)
    const binding = bind.mock.calls.at(-1)![0]!
    binding.insert('one')
    binding.insert('two')
    for (const cb of paints) cb(0)
    expect(box.value).toBe('left one two right')
  } finally {
    vi.unstubAllGlobals()
  }
})

describe('a composer whose conversation opens on send', () => {
  const renderHome = (open: () => Promise<string | undefined>) =>
    act(async () =>
      root.render(
        <>
          <VoiceInputMessage voice={voice} textareaRef={boxRef} />
          <VoiceInputButton
            voice={voice}
            sessionId={undefined}
            openSession={open}
            daemonFeatures={mocks.daemonFeatures}
            scope="home"
            textareaRef={boxRef}
            setDraft={setDraft}
          />
        </>
      )
    )

  it('offers the button before the relay can be asked, and opens the conversation for the first clip', async () => {
    mocks.relayFeatures = undefined
    mocks.transcribe.mockResolvedValue({ ok: true, text: 'on Friday' })
    const open = vi.fn(async () => 's-late')
    await renderHome(open)
    await settle()
    expect(button()).not.toBeNull()
    await act(async () => button()!.click())
    await settle()
    expect(button()?.getAttribute('aria-pressed')).toBe('true')
    expect(open).not.toHaveBeenCalled()
    await act(async () => button()!.click())
    await settle()
    expect(open).toHaveBeenCalledTimes(1)
    expect(mocks.transcribe).toHaveBeenCalledWith('s-late', expect.anything(), expect.any(AbortSignal))
    expect(setDraft).toHaveBeenCalledWith('on Friday')
  })

  it('keeps the clip for Retry when the conversation did not open', async () => {
    mocks.relayFeatures = undefined
    const open = vi.fn(async (): Promise<string | undefined> => undefined)
    await renderHome(open)
    await settle()
    await act(async () => button()!.click())
    await settle()
    await act(async () => button()!.click())
    await settle()
    expect(mocks.transcribe).not.toHaveBeenCalled()
    expect(byText('Retry')).toBeDefined()
  })

  it('is absent where the daemon does not serve voice input', async () => {
    mocks.relayFeatures = undefined
    mocks.daemonFeatures = []
    await renderHome(async () => 's-late')
    await settle()
    expect(button()).toBeNull()
  })
})
