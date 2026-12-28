// The daemon's side of webchat voice input (webchat-voice-input.md §5, §5.2): one call in flight for a caller, a budget of billed seconds, and exactly one answer.
import {
  WEBCHAT_VOICE_TEXT_MAX,
  type ProviderCredential,
  type WebchatVoiceClip,
  type WebchatVoiceOutcome,
  type WebchatVoiceReason
} from '@agentconnect.md/protocol'
import { TranscriptionError, type Transcription } from './transcription.js'

/** How long one call may take from its admission, the credential request included; inside the relay's 30 seconds from the ack (§4.2). */
export const WEBCHAT_VOICE_TIMEOUT_MS = 25_000
/** One user's billed seconds in a rolling hour: six of the console's longest recordings. */
export const VOICE_USER_SECONDS_PER_HOUR = 1_800
/** One organization's billed seconds in a rolling hour, on this daemon. */
export const VOICE_ORG_SECONDS_PER_HOUR = 14_400

const HOUR_MS = 3_600_000
// ponytail: an endpoint that reports no billed seconds is counted at the console's 16 kbit/s, which undercounts a lower bitrate; read the container's length if such an endpoint is in use.
const FALLBACK_BYTES_PER_SECOND = 2_000

export interface WebchatVoiceConfig {
  enabled: boolean
  userSecondsPerHour: number
  orgSecondsPerHour: number
}

/** The operator's switch and budgets, read once at start. Off unless `WEBCHAT_VOICE_ENABLED` says otherwise (§5). */
export function webchatVoiceConfig(env: NodeJS.ProcessEnv = process.env): WebchatVoiceConfig {
  const seconds = (value: string | undefined, fallback: number): number => {
    const n = Number(value?.trim())
    return value?.trim() && Number.isFinite(n) && n > 0 ? n : fallback
  }
  return {
    enabled: ['1', 'true'].includes(env.WEBCHAT_VOICE_ENABLED?.trim().toLowerCase() ?? ''),
    userSecondsPerHour: seconds(env.WEBCHAT_VOICE_USER_SECONDS_PER_HOUR, VOICE_USER_SECONDS_PER_HOUR),
    orgSecondsPerHour: seconds(env.WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR, VOICE_ORG_SECONDS_PER_HOUR)
  }
}

/** Billed seconds over a rolling hour, by key. ponytail: this process's memory, so a restart empties it and each pool member counts for itself (§5.2); one ledger for a pool is the step after. */
class HourBudget {
  private readonly spent = new Map<string, { at: number; seconds: number }[]>()

  used(key: string, now: number): number {
    for (const [k, entries] of this.spent) {
      const kept = entries.filter((e) => now - e.at < HOUR_MS)
      if (kept.length) this.spent.set(k, kept)
      else this.spent.delete(k)
    }
    return (this.spent.get(key) ?? []).reduce((sum, e) => sum + e.seconds, 0)
  }

  add(key: string, seconds: number, now: number): void {
    this.spent.set(key, [...(this.spent.get(key) ?? []), { at: now, seconds }])
  }
}

export interface WebchatVoiceCall {
  agentId: string
  conversationId: string
  /** The relay-stamped user; a call with none is counted against its conversation. */
  userId?: string
  clip: WebchatVoiceClip
}

export interface WebchatVoiceDeps {
  config: WebchatVoiceConfig
  /** The organization's transcription credential, null where none is configured; rejects when it cannot be asked. */
  credentials(agentId: string, signal: AbortSignal): Promise<ProviderCredential | null>
  transcribe(
    credentials: ProviderCredential,
    audio: Buffer,
    mime: WebchatVoiceClip['mimeType'],
    signal: AbortSignal
  ): Promise<Transcription>
  /** The organization an agent belongs to, whose key a call spends. */
  orgOf(agentId: string): string | undefined
  now(): number
  log: { info(message: string): void }
  timeoutMs?: number
}

export class WebchatVoice {
  private readonly inFlight = new Set<string>()
  private readonly budget = new HourBudget()

  constructor(private readonly deps: WebchatVoiceDeps) {}

  /** Admit a call and answer it once, later; false while a call of the same caller runs (§5 step 2). */
  start(call: WebchatVoiceCall, answer: (outcome: WebchatVoiceOutcome) => void): boolean {
    const who = call.userId ?? `conversation:${call.conversationId}`
    if (this.inFlight.has(who)) return false
    this.inFlight.add(who)
    const started = this.deps.now()
    const bytes = Buffer.byteLength(call.clip.data, 'base64')
    void this.run(call, who)
      .catch((error): WebchatVoiceOutcome => ({ ok: false, reason: reasonOf(error) }))
      .then((outcome) => {
        // The slot goes before the answer does, so a Retry the answer prompts is not refused by its own call.
        this.inFlight.delete(who)
        this.deps.log.info(
          `webchat voice: ${call.conversationId} ${call.clip.mimeType} ${bytes} bytes → ${outcome.ok ? 'ok' : outcome.reason} in ${this.deps.now() - started} ms`
        )
        answer(outcome)
      })
    return true
  }

  private async run(call: WebchatVoiceCall, who: string): Promise<WebchatVoiceOutcome> {
    const org = this.deps.orgOf(call.agentId)
    const userKey = `user:${org ?? ''}:${who}`
    const orgKey = org === undefined ? undefined : `org:${org}`
    const { config } = this.deps
    const now = this.deps.now()
    if (this.budget.used(userKey, now) >= config.userSecondsPerHour) return failed('limited')
    if (orgKey !== undefined && this.budget.used(orgKey, now) >= config.orgSecondsPerHour) return failed('limited')
    const signal = AbortSignal.timeout(this.deps.timeoutMs ?? WEBCHAT_VOICE_TIMEOUT_MS)
    const credentials = await this.deps.credentials(call.agentId, signal)
    if (!credentials) return failed('unavailable')
    const audio = Buffer.from(call.clip.data, 'base64')
    const result = await this.deps.transcribe(credentials, audio, call.clip.mimeType, signal)
    // Counted whatever becomes of the text: the provider billed it.
    const seconds = result.billedSeconds ?? Math.ceil(audio.byteLength / FALLBACK_BYTES_PER_SECOND)
    const billedAt = this.deps.now()
    this.budget.add(userKey, seconds, billedAt)
    if (orgKey !== undefined) this.budget.add(orgKey, seconds, billedAt)
    // An event over the schema's bound would fail the relay's decode and leave the composer waiting.
    if (result.text.length > WEBCHAT_VOICE_TEXT_MAX) return failed('refused')
    return { ok: true, text: result.text }
  }
}

const failed = (reason: WebchatVoiceReason): WebchatVoiceOutcome => ({ ok: false, reason })

/** A refused key or endpoint is `unavailable`, a refused clip `refused`, and everything else, the handler's own timeout included, `failed`. */
function reasonOf(error: unknown): WebchatVoiceReason {
  if (!(error instanceof TranscriptionError)) return 'failed'
  return error.kind === 'refused' ? 'unavailable' : error.kind === 'chunk' ? 'refused' : 'failed'
}
