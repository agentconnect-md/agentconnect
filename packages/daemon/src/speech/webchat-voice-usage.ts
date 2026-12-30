// The count of webchat voice use (webchat-voice-input.md §5.2): calls and billed seconds by agent and UTC day, reported to the Control Plane as each call is counted.
import { randomUUID } from 'node:crypto'
import type { Clock, TimerHandle } from '@agentconnect.md/connection'
import type { WebchatVoiceUsageReport } from '@agentconnect.md/protocol'

/** How long what the link did not take waits before it is sent again. */
export const WEBCHAT_VOICE_USAGE_REPORT_MS = 60_000

/** What became of one report: it left, the link cannot take it now, or this Control Plane never takes one. */
export type WebchatVoiceUsageSend = 'sent' | 'unavailable' | 'unsupported'

export interface WebchatVoiceUsageDeps {
  clock: Clock
  /** Sends one report; `unavailable` keeps it for the next flush, while `unsupported` and a throw drop it. */
  send(report: WebchatVoiceUsageReport): WebchatVoiceUsageSend
  log: { info(message: string): void }
  newId?: () => string
}

type Addition = Omit<WebchatVoiceUsageReport, 'reportId'>

// ponytail: this process's memory, so a daemon that dies loses what the link had not taken (§5.2); this is a view of use and a budget's input, not a bill.
export class WebchatVoiceUsage {
  private readonly additions = new Map<string, Addition>()
  private unsent: WebchatVoiceUsageReport[] = []
  private timer: TimerHandle | undefined
  private stopped = false
  private unsupportedLogged = false

  constructor(private readonly deps: WebchatVoiceUsageDeps) {}

  /** Count one call of an agent at its billed seconds, on the UTC day it is counted. */
  add(agentId: string, billedSeconds: number): void {
    const day = new Date(this.deps.clock.now()).toISOString().slice(0, 10)
    const key = `${agentId} ${day}`
    const addition = this.additions.get(key) ?? { agentId, day, calls: 0, billedSeconds: 0 }
    addition.calls += 1
    addition.billedSeconds += billedSeconds
    this.additions.set(key, addition)
    // Sent as it is counted: the Control Plane's budget reads what has arrived (§5.2).
    this.flush()
    if (this.additions.size > 0 || this.unsent.length > 0) this.arm()
  }

  /** Report what was added since the last report; whatever the link does not take waits for the next flush. */
  flush(): void {
    // A report that did not leave goes again under the id it was given, so the Control Plane adds it once.
    this.unsent = this.unsent.filter((report) => !this.settled(report))
    // While one waits the link is taking none, so the additions stay summed by agent and day.
    if (this.unsent.length > 0) return
    for (const [key, addition] of this.additions) {
      this.additions.delete(key)
      const report = { reportId: (this.deps.newId ?? randomUUID)(), ...addition }
      if (this.settled(report)) continue
      this.unsent.push(report)
      break
    }
  }

  /** The last report, sent while the Control Plane link is still up; nothing is counted after it. */
  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) this.deps.clock.clearTimeout(this.timer)
    this.timer = undefined
    this.flush()
  }

  /** Whether a report needs no further send: it left, or it can never be taken. */
  private settled(report: WebchatVoiceUsageReport): boolean {
    try {
      const sent = this.deps.send(report)
      // Said once: a report now leaves with every clip.
      if (sent === 'unsupported' && !this.unsupportedLogged) {
        this.unsupportedLogged = true
        this.deps.log.info('webchat voice: the Control Plane takes no usage report, dropped')
      }
      return sent !== 'unavailable'
    } catch (error) {
      // A report the frame layer refuses, as for an agent this daemon no longer serves, is refused every time.
      this.deps.log.info(`webchat voice: usage report dropped (${error instanceof Error ? error.name : 'error'})`)
      return true
    }
  }

  // Armed only while something waits, so an idle daemon holds no timer.
  private arm(): void {
    if (this.timer !== undefined || this.stopped) return
    this.timer = this.deps.clock.setTimeout(() => {
      this.timer = undefined
      this.flush()
      if (this.additions.size > 0 || this.unsent.length > 0) this.arm()
    }, WEBCHAT_VOICE_USAGE_REPORT_MS)
  }
}
