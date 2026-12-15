import { describe, expect, it } from 'vitest'
import { Computer } from '../computer.js'
import { ChannelAuthority } from '../cp/authority.js'
import { CONSOLE_STOP_REASON, consoleStopHandler } from '../cp/console-stop.js'
import { FakeDriver, testConfig } from '../testing.js'
import { harness } from './testing.js'

const MEETING = '00000000-0000-4000-8000-00000000aaaa'
const AGENT = '00000000-0000-4000-8000-0000000000bb'
const caller = { client: `${AGENT}/sess-1`, agent: { agentId: AGENT, sessionId: 'sess-1' } }
const args = { meetingId: MEETING, code: 'abc-defg-hij', displayName: 'Notetaker' }
const flush = () => new Promise((resolve) => setImmediate(resolve))

// The Computer's controls wired to the meetings as the daemon wires them: its halt hook ends every meeting.
function wired() {
  const meetings = harness({ halted: () => computer.haltReason() })
  const computer: Computer = new Computer({
    driver: new FakeDriver(),
    config: testConfig({ actionScreenshot: false }),
    onHalt: (reason) => void meetings.meetings.stopAll(reason)
  })
  const authority = new ChannelAuthority({
    registered: true,
    onLost: (state) => computer.suspend(state.kind === 'revoked' ? 'computer revoked' : 'Control Plane unreachable')
  })
  meetings.meetings.start(args, caller)
  meetings.joins[0]!.emit({ state: 'in_call' })
  return { ...meetings, computer, authority }
}

describe('controls end a meeting (meeting-notetaker.md §4.1)', () => {
  it.each([
    ['an owner pause', (w: ReturnType<typeof wired>) => w.computer.pause('the owner paused this computer'), /owner/],
    [
      'a console Stop',
      (w: ReturnType<typeof wired>) =>
        consoleStopHandler(w.computer, () => undefined)({ at: new Date().toISOString() }),
      new RegExp(CONSOLE_STOP_REASON.slice(0, 20))
    ],
    ['a revoke', (w: ReturnType<typeof wired>) => w.authority.revoke('removed by an owner'), /revoked/]
  ])('%s ends it as failed computer_stopped', async (_name, control, detail) => {
    const w = wired()
    control(w)
    await flush()
    expect(w.joins[0]!.leaves).toBe(1)
    expect(w.meetings.state(MEETING)).toMatchObject({ state: 'failed', reason: 'computer_stopped', detail })
    expect(w.records.at(-1)).toMatchObject({ tool: 'meeting_leave', outcome: 'error', code: 'computer_stopped' })
    w.authority.close()
  })

  it('refuses a new meeting while the owner has paused the Computer', () => {
    const w = wired()
    w.computer.pause('the owner paused this computer')
    expect(w.meetings.start({ ...args, meetingId: '00000000-0000-4000-8000-00000000bbbb' }, caller)).toMatchObject({
      state: 'failed',
      reason: 'computer_stopped'
    })
    w.authority.close()
  })
})
