// The console's copy of the voice input contract and the rule for showing its button (webchat-voice-input.md §4, §6.1).

export const WEBCHAT_VOICE_FEATURE = 'webchat-voice-v1'
// The relay refuses a clip over this many decoded bytes, the inline image's budget.
export const WEBCHAT_VOICE_MAX_BYTES = 160 * 1024
// A call the relay took is answered within 80 seconds at the very worst; this stays above that.
export const VOICE_CALL_TIMEOUT_MS = 90_000

export type VoiceMimeType = 'audio/webm' | 'audio/ogg' | 'audio/mp4'
export interface VoiceClip {
  mimeType: VoiceMimeType
  /** Standard padded base64 of the clip's bytes. */
  data: string
}

export type VoiceReason = 'unavailable' | 'refused' | 'failed' | 'limited'
export type VoiceOutcome = { ok: true; text: string } | { ok: false; reason: VoiceReason }

const REASONS: readonly string[] = ['unavailable', 'refused', 'failed', 'limited']

/** An answer as the button reads it: a reason this console does not know, or a malformed answer, is `failed`. */
export function voiceOutcome(raw: unknown): VoiceOutcome {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as { ok?: unknown; text?: unknown; reason?: unknown }
  if (o.ok === true && typeof o.text === 'string') return { ok: true, text: o.text }
  const reason = typeof o.reason === 'string' && REASONS.includes(o.reason) ? (o.reason as VoiceReason) : 'failed'
  return { ok: false, reason }
}

/** The first container this browser records of the three the contract takes, or undefined when it records none. */
export function voiceRecorderType(scope: { MediaRecorder?: { isTypeSupported?: (type: string) => boolean } }) {
  const supported = scope.MediaRecorder?.isTypeSupported
  if (!supported) return undefined
  return ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((type) => supported(type))
}

/** Whether this page can record at all: a secure context with a microphone API and a recorder. */
export function browserCanRecord(scope: {
  isSecureContext?: boolean
  navigator?: { mediaDevices?: { getUserMedia?: unknown } }
  MediaRecorder?: { isTypeSupported?: (type: string) => boolean }
}): boolean {
  return (
    scope.isSecureContext === true &&
    typeof scope.navigator?.mediaDevices?.getUserMedia === 'function' &&
    voiceRecorderType(scope) !== undefined
  )
}

// ponytail: remembered for the page's lifetime, so a reload asks the daemon once more.
const unavailable = new Set<string>()
/** A call on this conversation answered `unavailable`, so its button goes away. */
export function markVoiceUnavailable(sessionId: string): void {
  unavailable.add(sessionId)
}
export function voiceMarkedUnavailable(sessionId: string): boolean {
  return unavailable.has(sessionId)
}

/** The rule of §6.1; `relayFeatures` is undefined over AHP and until the webchat socket is ready. */
export function voiceInputAvailable(input: {
  daemonFeatures: readonly string[] | undefined
  relayFeatures: readonly string[] | undefined
  canRecord: boolean
  providerKeys: ReadonlyArray<{ provider: string; configured: boolean }> | undefined
  markedUnavailable: boolean
}): boolean {
  return (
    input.daemonFeatures?.includes(WEBCHAT_VOICE_FEATURE) === true &&
    input.relayFeatures?.includes(WEBCHAT_VOICE_FEATURE) === true &&
    input.canRecord &&
    input.providerKeys?.some((key) => key.provider === 'openai' && key.configured) === true &&
    !input.markedUnavailable
  )
}

// Han, kana, Hangul and full-width punctuation are written without spaces between phrases.
const UNSPACED = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/

/** Put a dictated phrase at the selection with one space of separation where the script uses one; the caret goes after it. */
export function insertPhrase(
  value: string,
  start: number,
  end: number,
  phrase: string
): { value: string; caret: number } {
  const text = phrase.trim()
  const before = value.slice(0, start)
  const after = value.slice(end)
  if (!text) return { value, caret: end }
  const spaced = (left: string, right: string): boolean =>
    left !== '' &&
    right !== '' &&
    !/\s/.test(left) &&
    !/\s/.test(right) &&
    !UNSPACED.test(left) &&
    !UNSPACED.test(right)
  const lead = spaced(before.slice(-1), text[0]!) ? ' ' : ''
  const tail = spaced(text.slice(-1), after.slice(0, 1)) ? ' ' : ''
  const inserted = `${before}${lead}${text}`
  return { value: `${inserted}${tail}${after}`, caret: inserted.length }
}
