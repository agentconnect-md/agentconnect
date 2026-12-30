// The daemon's side of webchat voice input (webchat-voice-input.md §5, §5.2): one call in flight for a caller, a budget of billed seconds, and exactly one answer.
import {
  WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR,
  WEBCHAT_VOICE_REASONS,
  WEBCHAT_VOICE_TEXT_MAX,
  type ProviderCredential,
  type WebchatVoiceClip,
  type WebchatVoiceOutcome,
  type WebchatVoiceReason
} from '@agentconnect.md/protocol'
import { TranscriptionError, type Transcription } from './transcription.js'
import type { WebchatVoiceMetrics } from './webchat-voice-metrics.js'

/** How long one call may take from its admission, the credential request included; inside the relay's 30 seconds from the ack (§4.2). */
export const WEBCHAT_VOICE_TIMEOUT_MS = 25_000
/** One user's billed seconds in a rolling hour: six of the console's longest recordings. */
export const VOICE_USER_SECONDS_PER_HOUR = 1_800
/** One organization's billed seconds in a rolling hour on this daemon, toward a Control Plane that does not hold the budget (§5.2); an operator's own figure applies either way. */
export const VOICE_ORG_SECONDS_PER_HOUR = WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR

const HOUR_MS = 3_600_000
// ponytail: an endpoint that reports no billed seconds is counted at the console's 16 kbit/s, which undercounts a lower bitrate; read the container's length if such an endpoint is in use.
const FALLBACK_BYTES_PER_SECOND = 2_000

export interface WebchatVoiceConfig {
  enabled: boolean
  userSecondsPerHour: number
  orgSecondsPerHour: number
  /** The operator set the organization's figure on this daemon, so it caps what this daemon serves even where the Control Plane holds the budget (§5.2). */
  orgSecondsPerHourSet?: boolean
}

/** The operator's switch and budgets, read once at start. On unless `WEBCHAT_VOICE_ENABLED` is set to anything that does not plainly say on, so a misspelt off still turns it off (§5); a budget of 0 answers every call `limited`. */
export function webchatVoiceConfig(env: NodeJS.ProcessEnv = process.env): WebchatVoiceConfig {
  const seconds = (value: string | undefined, fallback: number): number => {
    const n = Number(value?.trim())
    return value?.trim() && Number.isFinite(n) && n >= 0 ? n : fallback
  }
  const org = seconds(env.WEBCHAT_VOICE_ORG_SECONDS_PER_HOUR, Number.NaN)
  return {
    enabled: ['', '1', 'true', 'yes', 'on'].includes(env.WEBCHAT_VOICE_ENABLED?.trim().toLowerCase() ?? ''),
    userSecondsPerHour: seconds(env.WEBCHAT_VOICE_USER_SECONDS_PER_HOUR, VOICE_USER_SECONDS_PER_HOUR),
    orgSecondsPerHour: Number.isNaN(org) ? VOICE_ORG_SECONDS_PER_HOUR : org,
    ...(Number.isNaN(org) ? {} : { orgSecondsPerHourSet: true })
  }
}

/** Billed seconds over a rolling hour, by key. ponytail: this process's memory, so a restart empties it and each pool member counts for itself (§5.2); the organization's budget is the Control Plane's where it holds one, a user's stays here. */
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
  /** The organization's transcription credential, null where none is configured or its voice input is off, `limited` where the Control Plane's budget for it is used; rejects when it cannot be asked. */
  credentials(agentId: string, signal: AbortSignal): Promise<ProviderCredential | null | 'limited'>
  /** Whether the Control Plane holds the organization's budget and checks it with the credential (§5.2); this daemon then checks its own only where its operator set one. */
  orgBudgetHeld?(): boolean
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
  /** One call counted against the budgets, for the count of use an owner sees (§5.2). */
  counted?(agentId: string, billedSeconds: number): void
  metrics?: WebchatVoiceMetrics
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
    let cause = ''
    void this.run(call, who)
      .catch((error): WebchatVoiceOutcome => {
        // What failed, for the operator: a provider's status, a timeout or an unreachable Control Plane read the same to the composer.
        cause = ` (${causeOf(error)})`
        return { ok: false, reason: reasonOf(error) }
      })
      .then((outcome) => {
        // The slot goes before the answer does, so a Retry the answer prompts is not refused by its own call.
        this.inFlight.delete(who)
        this.deps.log.info(
          `webchat voice: ${call.conversationId} ${call.clip.mimeType} ${bytes} bytes → ${outcome.ok ? 'ok' : outcome.reason}${cause} in ${this.deps.now() - started} ms`
        )
        // The wire's reason is an open string; the metric's attribute stays one of the defined ones.
        this.deps.metrics?.answered(
          outcome.ok ? 'ok' : (WEBCHAT_VOICE_REASONS.find((reason) => reason === outcome.reason) ?? 'failed')
        )
        answer(outcome)
      })
      .catch((error) => this.deps.log.info(`webchat voice: ${call.conversationId} answer not sent (${causeOf(error)})`))
    return true
  }

  private async run(call: WebchatVoiceCall, who: string): Promise<WebchatVoiceOutcome> {
    // An agent whose organization this daemon cannot name still spends a key, so those share one bucket and the organization budget always binds.
    const org = this.deps.orgOf(call.agentId) ?? ''
    const userKey = `user:${org}:${who}`
    const orgKey = `org:${org}`
    const { config } = this.deps
    const now = this.deps.now()
    if (this.budget.used(userKey, now) >= config.userSecondsPerHour) return failed('limited')
    const ownOrgBudget = config.orgSecondsPerHourSet === true || !this.deps.orgBudgetHeld?.()
    if (ownOrgBudget && this.budget.used(orgKey, now) >= config.orgSecondsPerHour) return failed('limited')
    const signal = AbortSignal.timeout(this.deps.timeoutMs ?? WEBCHAT_VOICE_TIMEOUT_MS)
    const credentials = await this.deps.credentials(call.agentId, signal)
    if (credentials === 'limited') return failed('limited')
    if (!credentials) return failed('unavailable')
    const audio = Buffer.from(call.clip.data, 'base64')
    const estimate = Math.ceil(audio.byteLength / FALLBACK_BYTES_PER_SECOND)
    const count = (seconds: number): void => {
      const at = this.deps.now()
      this.budget.add(userKey, seconds, at)
      this.budget.add(orgKey, seconds, at)
      this.deps.metrics?.billed(seconds)
      this.deps.counted?.(call.agentId, seconds)
    }
    let result: Transcription
    try {
      result = await this.deps.transcribe(credentials, audio, call.clip.mimeType, signal)
    } catch (error) {
      // A call the provider may have served, one that timed out or faulted after it left, is counted at the estimate; one it answered with an error status, a 429 included, was not billed.
      if (!(error instanceof TranscriptionError) || (error.kind === 'transient' && error.status === undefined))
        count(estimate)
      throw error
    }
    // Counted whatever becomes of the text: the provider billed it.
    count(result.billedSeconds ?? estimate)
    // An event over the schema's bound would fail the relay's decode and leave the composer waiting.
    if (result.text.length > WEBCHAT_VOICE_TEXT_MAX) return failed('refused')
    return { ok: true, text: result.text }
  }
}

const failed = (reason: WebchatVoiceReason): WebchatVoiceOutcome => ({ ok: false, reason })

/** What an error was, for the log: a transcription error's own message, which holds a status and no content, else the error's name and code alone. */
function causeOf(error: unknown): string {
  if (error instanceof TranscriptionError) return `${error.kind}: ${error.message}`
  if (!(error instanceof Error)) return 'unknown error'
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? `${error.name} ${code}` : error.name
}

/** A refused key or endpoint is `unavailable`, a refused clip `refused`, and everything else, the handler's own timeout included, `failed`. */
function reasonOf(error: unknown): WebchatVoiceReason {
  if (!(error instanceof TranscriptionError)) return 'failed'
  return error.kind === 'refused' ? 'unavailable' : error.kind === 'chunk' ? 'refused' : 'failed'
}
