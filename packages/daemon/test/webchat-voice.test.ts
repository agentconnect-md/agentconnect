// The daemon's webchat voice handler (webchat-voice-input.md §5, §5.2): admission, the error mapping, the timeout and the budgets.
import { describe, expect, it, vi } from 'vitest'
import { WEBCHAT_VOICE_TEXT_MAX, type ProviderCredential, type WebchatVoiceOutcome } from '@agentconnect.md/protocol'
import { transcribeClip, TranscriptionError, type Transcription } from '../src/speech/transcription.js'
import {
  VOICE_ORG_SECONDS_PER_HOUR,
  VOICE_USER_SECONDS_PER_HOUR,
  WebchatVoice,
  webchatVoiceConfig,
  type WebchatVoiceCall,
  type WebchatVoiceDeps
} from '../src/speech/webchat-voice.js'

const KEY: ProviderCredential = { apiKey: 'sk-test', endpoint: null, headers: {} }
const AGENT = '11111111-1111-4111-8111-111111111111'
const OTHER_AGENT = '22222222-2222-4222-8222-222222222222'
const CONV = '33333333-3333-4333-8333-333333333333'
const HOUR_MS = 3_600_000
const clip = (bytes = 2_000) => ({ mimeType: 'audio/webm' as const, data: Buffer.alloc(bytes, 1).toString('base64') })

function setup(over: Partial<WebchatVoiceDeps> = {}) {
  let now = 1_000_000
  const lines: string[] = []
  const transcribe = vi.fn(async (): Promise<Transcription> => ({ text: 'hello', billedSeconds: 10 }))
  const credentials = vi.fn(async (): Promise<ProviderCredential | null | 'limited'> => KEY)
  const voice = new WebchatVoice({
    config: { enabled: true, userSecondsPerHour: 30, orgSecondsPerHour: 100 },
    credentials,
    transcribe,
    orgOf: (agentId) => (agentId === AGENT ? 'org-a' : 'org-b'),
    now: () => now,
    log: { info: (line) => lines.push(line) },
    ...over
  })
  const call = (extra: Partial<WebchatVoiceCall> = {}): WebchatVoiceCall => ({
    agentId: AGENT,
    conversationId: CONV,
    userId: 'user-1',
    clip: clip(),
    ...extra
  })
  /** Start a call and wait for its one answer. */
  const ask = (extra: Partial<WebchatVoiceCall> = {}): Promise<WebchatVoiceOutcome> =>
    new Promise((resolve, reject) => {
      if (!voice.start(call(extra), resolve)) reject(new Error('not admitted'))
    })
  return { voice, call, ask, transcribe, credentials, lines, advance: (ms: number) => (now += ms) }
}

describe('webchat voice — one call', () => {
  it('answers the text and logs the size, type and outcome, never the text', async () => {
    const { ask, transcribe, lines } = setup()
    expect(await ask()).toEqual({ ok: true, text: 'hello' })
    const [, audio, mime] = transcribe.mock.calls[0] as unknown as [unknown, Buffer, string]
    expect(audio.byteLength).toBe(2_000)
    expect(mime).toBe('audio/webm')
    expect(lines).toEqual([
      expect.stringMatching(new RegExp(`^webchat voice: ${CONV} audio/webm 2000 bytes → ok in \\d+ ms$`))
    ])
    expect(lines.join()).not.toContain('hello')
  })

  it('answers unavailable where no credential is configured, and failed where it cannot be asked', async () => {
    const none = setup({ credentials: async () => null })
    expect(await none.ask()).toEqual({ ok: false, reason: 'unavailable' })
    expect(none.transcribe).not.toHaveBeenCalled()
    const down = setup({ credentials: async () => Promise.reject(new Error('control plane unavailable')) })
    expect(await down.ask()).toEqual({ ok: false, reason: 'failed' })
  })

  it('maps each transcription error onto its reason', async () => {
    for (const [kind, reason] of [
      ['refused', 'unavailable'],
      ['chunk', 'refused'],
      ['transient', 'failed']
    ] as const) {
      const { ask } = setup({ transcribe: async () => Promise.reject(new TranscriptionError(kind, 'x')) })
      expect(await ask()).toEqual({ ok: false, reason })
    }
    const { ask } = setup({ transcribe: async () => Promise.reject(new Error('anything else')) })
    expect(await ask()).toEqual({ ok: false, reason: 'failed' })
  })

  it("answers failed at the handler's own timeout, which covers the credential request too", async () => {
    const aborted = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    const slowProvider = setup({ timeoutMs: 20, transcribe: (_c, _a, _m, signal) => aborted(signal) })
    expect(await slowProvider.ask()).toEqual({ ok: false, reason: 'failed' })
    const slowKey = setup({ timeoutMs: 20, credentials: (_agent, signal) => aborted(signal) })
    expect(await slowKey.ask()).toEqual({ ok: false, reason: 'failed' })
  })

  it('refuses text over the limit rather than send an event the relay cannot decode', async () => {
    const { ask } = setup({ transcribe: async () => ({ text: 'x'.repeat(WEBCHAT_VOICE_TEXT_MAX + 1) }) })
    expect(await ask()).toEqual({ ok: false, reason: 'refused' })
  })
})

describe('webchat voice — one call in flight for a caller', () => {
  it('refuses a second call of the same user while one runs, and frees the place on every outcome', async () => {
    const pending: ((result: Transcription | Error) => void)[] = []
    const { voice, call } = setup({
      transcribe: () =>
        new Promise<Transcription>((resolve, reject) => {
          pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)))
        })
    })
    for (const result of [{ text: 'ok' }, new TranscriptionError('transient', 'down'), new Error('boom')]) {
      const answered = new Promise<WebchatVoiceOutcome>((resolve) => expect(voice.start(call(), resolve)).toBe(true))
      expect(voice.start(call(), () => undefined)).toBe(false)
      await vi.waitFor(() => expect(pending).toHaveLength(1))
      pending.shift()!(result)
      await answered
    }
  })

  it("does not hold another user behind one user's call", () => {
    const { voice, call } = setup({ transcribe: () => new Promise<Transcription>(() => undefined) })
    expect(voice.start(call(), () => undefined)).toBe(true)
    expect(voice.start(call({ userId: 'user-2' }), () => undefined)).toBe(true)
  })

  it('answers before the provider does: the ack does not wait for the call', () => {
    const { voice, call, transcribe } = setup({ transcribe: vi.fn(() => new Promise<Transcription>(() => undefined)) })
    expect(voice.start(call(), () => undefined)).toBe(true)
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('counts a call with no user against its conversation', async () => {
    const { voice, call } = setup({ transcribe: () => new Promise<Transcription>(() => undefined) })
    expect(voice.start(call({ userId: undefined }), () => undefined)).toBe(true)
    expect(voice.start(call({ userId: undefined }), () => undefined)).toBe(false)
    const elsewhere = '44444444-4444-4444-8444-444444444444'
    expect(voice.start(call({ userId: undefined, conversationId: elsewhere }), () => undefined)).toBe(true)
  })
})

describe('webchat voice — budgets over a rolling hour (§5.2)', () => {
  it("answers limited once a user's billed seconds reach the budget, with no provider call", async () => {
    const { ask, transcribe, credentials } = setup()
    for (let i = 0; i < 3; i++) expect((await ask()).ok).toBe(true)
    expect(await ask()).toEqual({ ok: false, reason: 'limited' })
    expect(transcribe).toHaveBeenCalledTimes(3)
    expect(credentials).toHaveBeenCalledTimes(3)
    // Another user of the same organization still has their own.
    expect((await ask({ userId: 'user-2' })).ok).toBe(true)
  })

  it("answers limited once the organization's seconds reach its budget, whoever asks", async () => {
    const { ask } = setup({ config: { enabled: true, userSecondsPerHour: 1_000, orgSecondsPerHour: 25 } })
    for (const userId of ['a', 'b', 'c']) expect((await ask({ userId })).ok).toBe(true)
    expect(await ask({ userId: 'd' })).toEqual({ ok: false, reason: 'limited' })
    // Another organization's agent is not counted against this one, for the same user.
    expect((await ask({ userId: 'a', agentId: OTHER_AGENT })).ok).toBe(true)
  })

  it("leaves the organization's budget to a Control Plane that holds it, and still keeps a user's own", async () => {
    const { ask } = setup({ orgBudgetHeld: () => true })
    // Ten users at ten seconds each pass the organization's hundred here: the Control Plane is the one counting them.
    for (let user = 0; user < 12; user++) expect((await ask({ userId: `user-${user}` })).ok).toBe(true)
    for (let i = 0; i < 2; i++) await ask({ userId: 'user-0' })
    expect(await ask({ userId: 'user-0' })).toEqual({ ok: false, reason: 'limited' })
  })

  it("still caps what it serves at the operator's own figure where the Control Plane holds the budget", async () => {
    const config = { enabled: true, userSecondsPerHour: 1_000, orgSecondsPerHour: 25, orgSecondsPerHourSet: true }
    const { ask, credentials } = setup({ orgBudgetHeld: () => true, config })
    for (const userId of ['a', 'b', 'c']) expect((await ask({ userId })).ok).toBe(true)
    expect(await ask({ userId: 'd' })).toEqual({ ok: false, reason: 'limited' })
    // Refused here, before the Control Plane is asked.
    expect(credentials).toHaveBeenCalledTimes(3)
  })

  it("answers limited where the Control Plane's budget refuses the credential, with no provider call", async () => {
    const { ask, transcribe } = setup({ orgBudgetHeld: () => true, credentials: async () => 'limited' })
    expect(await ask()).toEqual({ ok: false, reason: 'limited' })
    expect(transcribe).not.toHaveBeenCalled()
  })

  it('lets seconds leave the count an hour after they were billed', async () => {
    const { ask, advance } = setup()
    for (let i = 0; i < 3; i++) await ask()
    advance(HOUR_MS - 1)
    expect(await ask()).toEqual({ ok: false, reason: 'limited' })
    advance(1)
    expect((await ask()).ok).toBe(true)
  })

  it("counts a clip's bytes at 16 kbit/s where the endpoint reports no figure", async () => {
    // 2 000 bytes a second: three clips of 20 000 bytes are 30 seconds, the user's whole budget here.
    const { ask } = setup({ transcribe: async () => ({ text: 'hello' }) })
    for (let i = 0; i < 3; i++) expect((await ask({ clip: clip(20_000) })).ok).toBe(true)
    expect(await ask({ clip: clip(20_000) })).toEqual({ ok: false, reason: 'limited' })
  })

  it('counts what was billed even when the text is refused', async () => {
    const { ask } = setup({
      transcribe: async () => ({ text: 'x'.repeat(WEBCHAT_VOICE_TEXT_MAX + 1), billedSeconds: 30 })
    })
    expect(await ask()).toEqual({ ok: false, reason: 'refused' })
    expect(await ask()).toEqual({ ok: false, reason: 'limited' })
  })
})

describe('webchat voice — what the budgets must not let through', () => {
  it('holds an agent whose organization is unknown to an organization budget all the same', async () => {
    const { ask } = setup({
      config: { enabled: true, userSecondsPerHour: 1_000, orgSecondsPerHour: 25 },
      orgOf: () => undefined
    })
    for (const userId of ['a', 'b', 'c']) expect((await ask({ userId })).ok).toBe(true)
    expect(await ask({ userId: 'd' })).toEqual({ ok: false, reason: 'limited' })
  })

  it('answers every call limited under a budget of zero, and asks for no credential', async () => {
    const { ask, credentials } = setup({ config: { enabled: true, userSecondsPerHour: 0, orgSecondsPerHour: 100 } })
    expect(await ask()).toEqual({ ok: false, reason: 'limited' })
    expect(credentials).not.toHaveBeenCalled()
  })

  it('counts a call that timed out or faulted after it left, at the estimate, so failures cannot run without end', async () => {
    // 20 000 bytes are ten seconds at the estimate: three failures fill this user's 30.
    for (const fault of [
      new TranscriptionError('transient', 'The OpenAI endpoint answered 500.'),
      new Error('aborted')
    ]) {
      const transcribe = vi.fn(async () => Promise.reject(fault))
      const { ask } = setup({ transcribe })
      for (let i = 0; i < 3; i++) expect(await ask({ clip: clip(20_000) })).toEqual({ ok: false, reason: 'failed' })
      expect(await ask({ clip: clip(20_000) })).toEqual({ ok: false, reason: 'limited' })
      expect(transcribe).toHaveBeenCalledTimes(3)
    }
  })

  it('does not count a call the provider refused outright, which it did not bill', async () => {
    for (const kind of ['refused', 'chunk'] as const) {
      const transcribe = vi.fn(async () => Promise.reject(new TranscriptionError(kind, 'x')))
      const { ask } = setup({ transcribe })
      for (let i = 0; i < 6; i++) expect((await ask({ clip: clip(20_000) })).ok).toBe(false)
      expect(transcribe).toHaveBeenCalledTimes(6)
    }
  })

  it('counts a call with no user against its conversation, and another conversation apart', async () => {
    const { ask } = setup()
    const elsewhere = '44444444-4444-4444-8444-444444444444'
    for (let i = 0; i < 3; i++) expect((await ask({ userId: undefined })).ok).toBe(true)
    expect(await ask({ userId: undefined })).toEqual({ ok: false, reason: 'limited' })
    expect((await ask({ userId: undefined, conversationId: elsewhere })).ok).toBe(true)
  })
})

describe('webchat voice — the count of use (§5.2)', () => {
  it('counts a call for its agent where the budgets count it: billed seconds, or the estimate', async () => {
    const counted = vi.fn()
    const served = setup({ counted })
    await served.ask()
    await served.ask({ agentId: OTHER_AGENT, userId: 'user-2' })
    expect(counted.mock.calls).toEqual([
      [AGENT, 10],
      [OTHER_AGENT, 10]
    ])

    counted.mockClear()
    const unmetered = setup({ counted, transcribe: async () => ({ text: 'hello' }) })
    await unmetered.ask({ clip: clip(20_000) })
    const faulted = setup({ counted, transcribe: async () => Promise.reject(new Error('aborted')) })
    await faulted.ask({ clip: clip(20_000) })
    expect(counted.mock.calls).toEqual([
      [AGENT, 10],
      [AGENT, 10]
    ])
  })

  it('counts nothing for a call that reached no provider or that the provider refused outright', async () => {
    const counted = vi.fn()
    await setup({ counted, credentials: async () => null }).ask()
    await setup({ counted, config: { enabled: true, userSecondsPerHour: 0, orgSecondsPerHour: 100 } }).ask()
    await setup({ counted, transcribe: async () => Promise.reject(new TranscriptionError('refused', 'x')) }).ask()
    expect(counted).not.toHaveBeenCalled()
  })

  it("tells the operator's metrics each outcome and the seconds counted, and nothing of who asked", async () => {
    const metrics = { answered: vi.fn(), billed: vi.fn() }
    const { ask } = setup({ metrics, config: { enabled: true, userSecondsPerHour: 10, orgSecondsPerHour: 100 } })
    await ask()
    await ask()
    expect(metrics.answered.mock.calls).toEqual([['ok'], ['limited']])
    expect(metrics.billed.mock.calls).toEqual([[10]])
  })
})

describe('webchat voice — what the log says of a failure', () => {
  it("names the provider's status, a timeout and a fault by its code, and still no content", async () => {
    const coded = Object.assign(new Error('the frame that failed: secret text'), {
      name: 'WireError',
      code: 'SCOPE_DENIED'
    })
    const cases: [Partial<WebchatVoiceDeps>, string][] = [
      [
        {
          transcribe: async () =>
            Promise.reject(new TranscriptionError('refused', 'The OpenAI endpoint answered 401 to transcription.'))
        },
        '→ unavailable (refused: The OpenAI endpoint answered 401 to transcription.) in'
      ],
      [{ credentials: async () => Promise.reject(coded) }, '→ failed (WireError SCOPE_DENIED) in'],
      [
        { transcribe: async () => Promise.reject(new DOMException('timed out', 'TimeoutError')) },
        '→ failed (TimeoutError) in'
      ]
    ]
    for (const [over, expected] of cases) {
      const { ask, lines } = setup(over)
      await ask()
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(expected)
      expect(lines[0]).not.toContain('secret text')
    }
  })

  it('logs an answer it could not send rather than leave a rejection unhandled', async () => {
    const { voice, call, lines } = setup()
    voice.start(call(), () => {
      throw new Error('socket gone')
    })
    await vi.waitFor(() => expect(lines.at(-1)).toBe(`webchat voice: ${CONV} answer not sent (Error)`))
    // The caller's place was freed before the answer was tried.
    expect(voice.start(call(), () => undefined)).toBe(true)
  })
})

describe('webchatVoiceConfig', () => {
  it('is on unless the operator turns it off, with the default budgets', () => {
    expect(webchatVoiceConfig({})).toEqual({
      enabled: true,
      userSecondsPerHour: VOICE_USER_SECONDS_PER_HOUR,
      orgSecondsPerHour: VOICE_ORG_SECONDS_PER_HOUR
    })
    // Whatever does not plainly say on turns it off: an operator who wrote a value meant to, and a misspelt off must not leave a key being spent.
    for (const off of ['0', 'false', ' FALSE ', 'no', 'off', 'disabled', 'n', 'none'])
      expect(webchatVoiceConfig({ WEBCHAT_VOICE_ENABLED: off }).enabled).toBe(false)
    // A value that turned it on before still does, and an empty one is no choice at all.
    for (const on of ['1', 'true', ' TRUE ', '', ' ', 'yes', 'on'])
      expect(webchatVoiceConfig({ WEBCHAT_VOICE_ENABLED: on }).enabled).toBe(true)
  })

  it("reads the operator's budgets, zero included, and keeps the default for a value that is not a count", () => {
    const set = webchatVoiceConfig({
      WEBCHAT_VOICE_USER_SECONDS_PER_HOUR: '600',
      WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR: ' 7200 '
    })
    expect([set.userSecondsPerHour, set.orgSecondsPerHour]).toEqual([600, 7_200])
    // An organization figure the operator set is marked as theirs, zero included; the default is not.
    expect(set.orgSecondsPerHourSet).toBe(true)
    expect(webchatVoiceConfig({ WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR: '0' })).toMatchObject({
      orgSecondsPerHour: 0,
      orgSecondsPerHourSet: true
    })
    expect(webchatVoiceConfig({ WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR: 'many' }).orgSecondsPerHourSet).toBeUndefined()
    // Zero is a budget an operator can mean: nobody may dictate.
    expect(webchatVoiceConfig({ WEBCHAT_VOICE_USER_SECONDS_PER_HOUR: '0' }).userSecondsPerHour).toBe(0)
    for (const bad of ['-5', 'many', ' ']) {
      expect(webchatVoiceConfig({ WEBCHAT_VOICE_USER_SECONDS_PER_HOUR: bad }).userSecondsPerHour).toBe(
        VOICE_USER_SECONDS_PER_HOUR
      )
    }
  })
})

it('keeps 429 retryable without reporting usage or consuming the user budget', async () => {
  const counted = vi.fn()
  const fetcher = vi.fn(async () => new Response(null, { status: 429 }))
  const { ask } = setup({
    counted,
    transcribe: (credentials, audio, mime, signal) =>
      transcribeClip({ credentials, audio, mime, signal, model: 'test', fetcher })
  })
  for (let i = 0; i < 4; i++) expect.soft(await ask({ clip: clip(20000) })).toEqual({ ok: false, reason: 'failed' })
  expect(counted).not.toHaveBeenCalled()
})
