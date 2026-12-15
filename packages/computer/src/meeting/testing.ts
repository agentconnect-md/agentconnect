// Test fakes for the meeting manager: a join the test drives instead of a browser.
import type { JoinMeetingOptions, JoinStatus, MeetingJoin } from '@agentconnect.md/meeting'
import type { AuditRecord } from '../audit.js'
import { MeetingManager, type MeetingLaunch } from './manager.js'

/** A join the test drives: `emit` reports a status, `leave` and `finish` end it. */
export class FakeJoin implements MeetingJoin {
  current: JoinStatus = { state: 'joining', attempts: 1 }
  chats: string[] = []
  chatFails = false
  leaves = 0
  readonly ended: Promise<JoinStatus>
  private resolve!: (status: JoinStatus) => void

  constructor(readonly options: JoinMeetingOptions) {
    this.ended = new Promise((resolve) => (this.resolve = resolve))
  }

  status(): JoinStatus {
    return { ...this.current }
  }

  emit(patch: Partial<JoinStatus>): void {
    this.current = { ...this.current, ...patch }
    this.options.onStatus?.(this.status())
  }

  finish(patch: Partial<JoinStatus>): JoinStatus {
    this.emit({ ...patch, endedAt: new Date().toISOString() })
    this.resolve(this.status())
    return this.status()
  }

  async sendChat(text: string): Promise<void> {
    if (this.chatFails) throw new Error('the meeting chat is not available')
    this.chats.push(text)
  }

  async leave(): Promise<JoinStatus> {
    this.leaves++
    if (this.current.state !== 'ended' && this.current.state !== 'failed')
      this.finish({ state: 'ended', detail: 'left' })
    return this.ended
  }
}

export function harness(options: { launch?: MeetingLaunch; halted?: () => string | undefined } = {}) {
  const joins: FakeJoin[] = []
  const records: AuditRecord[] = []
  const lines: string[] = []
  const launch = options.launch ?? {
    options: { chrome: '/usr/bin/google-chrome-stable', chromeArgs: ['--no-sandbox'] }
  }
  const meetings = new MeetingManager({
    launch: () => launch,
    halted: options.halted ?? (() => undefined),
    audit: (record) => records.push(record),
    log: (line) => lines.push(line),
    join: (joinOptions) => {
      const join = new FakeJoin(joinOptions)
      joins.push(join)
      return join
    }
  })
  return { meetings, joins, records, lines }
}
