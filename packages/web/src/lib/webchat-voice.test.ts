import { describe, expect, it } from 'vitest'
import {
  browserCanRecord,
  insertPhrase,
  markVoiceUnavailable,
  voiceInputAvailable,
  voiceMarkedUnavailable,
  voiceOutcome,
  voiceRecorderType,
  WEBCHAT_VOICE_FEATURE
} from './webchat-voice'

describe('voiceInputAvailable (webchat-voice-input.md §6.1)', () => {
  const all = {
    daemonFeatures: ['other', WEBCHAT_VOICE_FEATURE],
    relayFeatures: [WEBCHAT_VOICE_FEATURE],
    canRecord: true,
    providerKeys: [
      { provider: 'anthropic', configured: true },
      { provider: 'openai', configured: true }
    ],
    markedUnavailable: false
  }

  it('holds when the daemon, the relay, the browser and the organization all allow it', () => {
    expect(voiceInputAvailable(all)).toBe(true)
  })

  it.each([
    ['the daemon does not register the feature', { daemonFeatures: ['other'] }],
    ['the daemon is not known yet', { daemonFeatures: undefined }],
    ['the relay does not offer the feature', { relayFeatures: [] }],
    ['the conversation has no ready webchat socket, as over AHP', { relayFeatures: undefined }],
    ['the browser cannot record', { canRecord: false }],
    ['the provider keys are not read yet', { providerKeys: undefined }],
    ['the organization has no openai key', { providerKeys: [{ provider: 'anthropic', configured: true }] }],
    ['the openai key is listed and not configured', { providerKeys: [{ provider: 'openai', configured: false }] }],
    ['an earlier call answered unavailable', { markedUnavailable: true }]
  ])('does not hold when %s', (_name, change) => {
    expect(voiceInputAvailable({ ...all, ...change })).toBe(false)
  })

  it('remembers an unavailable answer for its conversation alone', () => {
    markVoiceUnavailable('session-a')
    expect(voiceMarkedUnavailable('session-a')).toBe(true)
    expect(voiceMarkedUnavailable('session-b')).toBe(false)
  })
})

describe('browserCanRecord', () => {
  const recorder = { isTypeSupported: (type: string) => type === 'audio/mp4' }
  const page = {
    isSecureContext: true,
    navigator: { mediaDevices: { getUserMedia: () => undefined } },
    MediaRecorder: recorder
  }

  it('takes the first container the browser records', () => {
    expect(voiceRecorderType(page)).toBe('audio/mp4')
    expect(voiceRecorderType({ MediaRecorder: { isTypeSupported: () => true } })).toBe('audio/webm;codecs=opus')
    expect(browserCanRecord(page)).toBe(true)
  })

  it.each([
    ['an insecure page', { ...page, isSecureContext: false }],
    ['no microphone API', { ...page, navigator: {} }],
    ['no recorder', { ...page, MediaRecorder: undefined }],
    ['a recorder with none of the three containers', { ...page, MediaRecorder: { isTypeSupported: () => false } }]
  ])('is false on %s', (_name, scope) => {
    expect(browserCanRecord(scope)).toBe(false)
  })
})

describe('voiceOutcome', () => {
  it('passes an answer with text through', () => {
    expect(voiceOutcome({ ok: true, text: 'hello' })).toEqual({ ok: true, text: 'hello' })
  })

  it.each(['unavailable', 'refused', 'failed', 'limited'] as const)('keeps the reason %s', (reason) => {
    expect(voiceOutcome({ ok: false, reason })).toEqual({ ok: false, reason })
  })

  it.each([[{ ok: false, reason: 'a-later-reason' }], [{ ok: true }], [null], ['text']])(
    'reads %j as failed',
    (raw) => {
      expect(voiceOutcome(raw)).toEqual({ ok: false, reason: 'failed' })
    }
  )
})

describe('insertPhrase', () => {
  it('puts a phrase into an empty draft with the caret after it', () => {
    expect(insertPhrase('', 0, 0, ' ship it ')).toEqual({ value: 'ship it', caret: 7 })
  })

  it('separates a phrase from the words on both sides with one space', () => {
    expect(insertPhrase('ship it', 7, 7, 'on Friday')).toEqual({ value: 'ship it on Friday', caret: 17 })
    expect(insertPhrase('ship Friday', 5, 5, 'it on')).toEqual({ value: 'ship it on Friday', caret: 10 })
  })

  it('adds no space where one or a newline is already there', () => {
    expect(insertPhrase('ship it ', 8, 8, 'on Friday').value).toBe('ship it on Friday')
    expect(insertPhrase('ship it\n', 8, 8, 'on Friday').value).toBe('ship it\non Friday')
  })

  it('replaces the selection', () => {
    expect(insertPhrase('ship it today', 8, 13, 'on Friday')).toEqual({ value: 'ship it on Friday', caret: 17 })
  })

  it('joins phrases in a script written without spaces', () => {
    // Two Chinese phrases, then a Chinese sentence ending in a full-width stop.
    const first = '\u4eca\u5929\u53d1\u5e03'
    const second = '\u5468\u4e94\u56de\u6eda'
    expect(insertPhrase(first, 4, 4, second).value).toBe(`${first}${second}`)
    expect(insertPhrase(`${first}\u3002`, 5, 5, 'ship it').value).toBe(`${first}\u3002ship it`)
  })

  it('leaves the draft alone for a phrase with no words', () => {
    expect(insertPhrase('ship it', 7, 7, '  ')).toEqual({ value: 'ship it', caret: 7 })
  })
})
