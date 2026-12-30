// @vitest-environment happy-dom
//
// A reply does not leave while its last dictated phrase is still on its way (webchat-voice-input.md §6.2); driven through the browser's own recorder API, faked.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceOutcome } from '@/lib/webchat-voice'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({ draft: 'ship it', transcribe: vi.fn() }))

vi.mock('swr', () => ({
  default: (key: unknown) => ({ data: key ? [{ provider: 'openai', configured: true }] : undefined })
}))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'o1' } }) }))
vi.mock('@/components/console/PlaygroundProvider', () => ({
  usePgDraft: () => mocks.draft,
  usePgDraftHasText: () => mocks.draft.trim() !== '',
  usePlayground: () => ({
    getPgImage: () => undefined,
    setPgImage: () => undefined,
    getPgFiles: () => [],
    setPgFiles: () => undefined,
    getPgRelayFeatures: () => ['webchat-voice-v1'],
    pgTranscribe: mocks.transcribe
  })
}))

const { ThreadComposer } = await import('./ThreadPanel')

const track = { stop: vi.fn() }
class FakeMediaRecorder {
  static isTypeSupported = (): boolean => true
  mimeType: string
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  constructor(_stream: unknown, options: { mimeType: string }) {
    this.mimeType = options.mimeType
  }
  start(): void {}
  stop(): void {
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob([new Uint8Array([7])]) })
      this.onstop?.()
    })
  }
}

let host: HTMLDivElement
let root: Root
const onSend = vi.fn()

const settle = (ms = 60) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))))
const box = () => host.querySelector<HTMLTextAreaElement>('textarea[data-thread-composer]')!
const mic = () => host.querySelector<HTMLButtonElement>('button[data-voice-input]')!
const sendButton = () => host.querySelector<HTMLButtonElement>('button[data-send-button="send"]')!
const enter = () =>
  act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
const click = (target: HTMLElement) => act(async () => target.click())

async function render() {
  await act(async () =>
    root.render(
      <ThreadComposer
        sessionId="s1#root"
        draftStorageId="thread:root"
        canReply
        checking={false}
        placeholder="Reply"
        sendLabel="Send"
        stopLabel="Stop"
        onSend={onSend}
        setDraft={(text) => (mocks.draft = text)}
        dock={null}
        queue={null}
        voice={{ sessionId: 's1', daemonFeatures: ['webchat-voice-v1'] }}
      />
    )
  )
}

beforeEach(async () => {
  window.__AC_ENV = { FEATURE_FLAGS: 'voice-input' }
  mocks.draft = 'ship it'
  Object.assign(globalThis, { isSecureContext: true, MediaRecorder: FakeMediaRecorder })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [track] }) }
  })
  localStorage.setItem('ac.voice-notice', '1')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await render()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.clearAllMocks()
  delete window.__AC_ENV
})

describe('sending from a composer with a recording open', () => {
  it('ends the recording on Enter and sends once its last phrase has arrived', async () => {
    let answer!: (outcome: VoiceOutcome) => void
    mocks.transcribe.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await enter()
    expect(onSend).toHaveBeenCalledTimes(1)

    expect(host.querySelector('[data-voice-wave]')).toBeNull()
    await click(mic())
    await settle()
    expect(mic().getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[data-voice-wave]')).not.toBeNull()
    expect(sendButton().disabled).toBe(false)
    expect(sendButton().title).toBe('')
    await enter()
    await settle()
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(mic().getAttribute('data-voice-input')).toBe('finishing')
    expect(mocks.transcribe).toHaveBeenCalledWith(
      's1',
      { mimeType: 'audio/webm', data: btoa('\u0007') },
      expect.any(AbortSignal)
    )
    expect(sendButton().disabled).toBe(true)
    expect(sendButton().title).toContain('Esc')
    await enter()
    await click(sendButton())
    expect(onSend).toHaveBeenCalledTimes(1)

    await act(async () => answer({ ok: true, text: 'on Friday' }))
    await settle()
    expect(mocks.draft).toBe('ship it on Friday')
    expect(onSend).toHaveBeenCalledTimes(2)
    expect(sendButton().disabled).toBe(false)
    expect(sendButton().title).toBe('')
    expect(track.stop).toHaveBeenCalled()
  })

  it('forgets the waiting send on Escape, and Enter then sends what is visible', async () => {
    let answer!: (outcome: VoiceOutcome) => void
    mocks.transcribe.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await click(mic())
    await settle()
    await enter()
    await settle()
    expect(onSend).not.toHaveBeenCalled()
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    await settle()
    expect(onSend).not.toHaveBeenCalled()
    expect(sendButton().disabled).toBe(false)
    await enter()
    expect(onSend).toHaveBeenCalledTimes(1)
    // The clip already on the wire keeps its turn until it is answered; the answer comes too late to send anything.
    await act(async () => answer({ ok: true, text: 'late' }))
    await settle()
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(mocks.draft).toBe('ship it')
  })

  it('does not send when the last phrase fails, and keeps the draft for Retry', async () => {
    mocks.transcribe.mockResolvedValue({ ok: false, reason: 'failed' })
    await click(mic())
    await settle()
    await enter()
    await settle()
    expect(onSend).not.toHaveBeenCalled()
    expect([...host.querySelectorAll('button')].some((button) => button.textContent === 'Retry')).toBe(true)
    expect(mocks.draft).toBe('ship it')
  })

  it('allows them again after a failure, and sending withdraws its Retry', async () => {
    mocks.transcribe.mockResolvedValue({ ok: false, reason: 'failed' })
    await click(mic())
    await settle()
    await click(mic())
    await settle()
    const retry = () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Retry')
    expect(retry()).toBeDefined()
    expect(sendButton().disabled).toBe(false)
    await enter()
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(retry()).toBeUndefined()
  })
})
