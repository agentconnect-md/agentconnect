import { describe, expect, it } from 'vitest'
import {
  browserCanRecord,
  insertPhrase,
  markVoiceUnavailable,
  voiceBudgetSeconds,
  voiceInputAvailable,
  voiceInputOff,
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
    organizationOff: false,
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
    ['the organization turned voice input off', { organizationOff: true }],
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

describe("an organization's voice input budget (webchat-voice-input.md §5.2)", () => {
  it('is off at a budget of zero, its own or the deployment it takes, and on where an older Control Plane says neither', () => {
    expect(voiceInputOff({ voiceInputSecondsPerHour: 0, voiceInputDefaultSecondsPerHour: 14_400 })).toBe(true)
    expect(voiceInputOff({ voiceInputSecondsPerHour: null, voiceInputDefaultSecondsPerHour: 0 })).toBe(true)
    expect(voiceInputOff({ voiceInputSecondsPerHour: 600, voiceInputDefaultSecondsPerHour: 0 })).toBe(false)
    expect(voiceInputOff({ voiceInputSecondsPerHour: null, voiceInputDefaultSecondsPerHour: 14_400 })).toBe(false)
    expect(voiceInputOff({})).toBe(false)
    expect(voiceInputOff(null)).toBe(false)
  })

  it('saves whole minutes as seconds, an empty field as the default, and refuses the rest', () => {
    expect(voiceBudgetSeconds('30', 14_400)).toBe(1_800)
    expect(voiceBudgetSeconds(' 6000 ', 14_400)).toBe(360_000)
    expect(voiceBudgetSeconds('', 14_400)).toBeNull()
    // With no default to fall back on, an empty field would turn voice input off: the switch does that, not this field.
    expect(voiceBudgetSeconds('', 0)).toBeUndefined()
    for (const bad of ['0', '-5', '1.5', '6001', 'abc', '1e2', '0x10', '+5', '-'])
      expect(voiceBudgetSeconds(bad, 14_400)).toBeUndefined()
  })
})
