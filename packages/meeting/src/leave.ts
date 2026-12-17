// The runner's own leave rules (google-meeting-service.md §7.4): alone with an audio veto, silent, or too long; a pure function of timed inputs.

export interface LeaveLimits {
  // Alone (one row, the bot) this long in a row.
  aloneLeaveMs: number
  // No level above the threshold this long.
  silenceLeaveMs: number
  // A level above this is sound.
  silenceThresholdDb: number
  // The longest a bot stays.
  maxDurationMs: number
}

/** §4.5's defaults: 2 minutes alone, 10 minutes silent, -50 dB, 4 hours. */
export const LEAVE_DEFAULTS: LeaveLimits = {
  aloneLeaveMs: 2 * 60_000,
  silenceLeaveMs: 10 * 60_000,
  silenceThresholdDb: -50,
  maxDurationMs: 4 * 60 * 60_000
}

export type LeaveReason = 'alone' | 'silent' | 'max_duration'

/** Fed head counts and audio levels with their times; `check` says whether to leave now and why. */
export class LeaveRules {
  readonly limits: LeaveLimits
  private aloneSince: number | undefined
  private lastSound: number

  constructor(
    joinedAt: number,
    limits: Partial<LeaveLimits> = {},
    // Where the duration cap counts from: a rejoin keeps the meeting's first admission (§5.5).
    private readonly capFrom = joinedAt
  ) {
    this.limits = { ...LEAVE_DEFAULTS, ...limits }
    this.lastSound = joinedAt
  }

  /** A participant-panel read: 1 starts or keeps the alone clock; more, zero or unknown (null) stops it. */
  observe(at: number, count: number | null): void {
    this.aloneSince = count === 1 ? (this.aloneSince ?? at) : undefined
  }

  /** An audio level of the call: sound restarts the alone clock, so a misread list never leaves while someone speaks. */
  level(at: number, db: number): void {
    if (!(db > this.limits.silenceThresholdDb)) return
    this.lastSound = Math.max(this.lastSound, at)
    if (this.aloneSince !== undefined) this.aloneSince = Math.max(this.aloneSince, at)
  }

  /** The reason to leave at `now`, if any: the cap first, then alone (only when `alone`, i.e. right after a fresh panel read), then silence. */
  check(now: number, alone = true): LeaveReason | undefined {
    if (now - this.capFrom >= this.limits.maxDurationMs) return 'max_duration'
    if (alone && this.aloneSince !== undefined && now - this.aloneSince >= this.limits.aloneLeaveMs) return 'alone'
    if (now - this.lastSound >= this.limits.silenceLeaveMs) return 'silent'
    return undefined
  }
}
