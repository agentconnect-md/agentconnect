// The count of webchat voice use (webchat-voice-input.md §5.2): what is added up, when it is reported, and what a failed send keeps.
import { describe, expect, it } from 'vitest'
import { WebchatVoiceUsageReport } from '@agentconnect.md/protocol'
import {
  WEBCHAT_VOICE_USAGE_REPORT_MS,
  WebchatVoiceUsage,
  type WebchatVoiceUsageSend
} from '../src/speech/webchat-voice-usage.js'
import { FakeClock } from './cp/fake-clock.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const OTHER_AGENT = '22222222-2222-4222-8222-222222222222'
const DAY_MS = 86_400_000
// The fake clock starts at the epoch, so the first UTC day is 1970-01-01.
const DAY_ONE = '1970-01-01'

function setup() {
  const clock = new FakeClock()
  const sent: WebchatVoiceUsageReport[] = []
  const tried: WebchatVoiceUsageReport[] = []
  const lines: string[] = []
  const link: { answer: WebchatVoiceUsageSend | Error } = { answer: 'sent' }
  let ids = 0
  const usage = new WebchatVoiceUsage({
    clock,
    send: (report) => {
      tried.push(report)
      if (link.answer instanceof Error) throw link.answer
      if (link.answer === 'sent') sent.push(report)
      return link.answer
    },
    log: { info: (line) => lines.push(line) },
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`
  })
  return { usage, clock, sent, tried, lines, link }
}

describe('webchat voice usage — what is added up', () => {
  it('reports each call as it is counted, one agent to a report', () => {
    const { usage, sent } = setup()
    usage.add(AGENT, 10)
    usage.add(AGENT, 2.5)
    usage.add(OTHER_AGENT, 7)
    expect(sent).toEqual([
      { reportId: expect.any(String), agentId: AGENT, day: DAY_ONE, calls: 1, billedSeconds: 10 },
      { reportId: expect.any(String), agentId: AGENT, day: DAY_ONE, calls: 1, billedSeconds: 2.5 },
      { reportId: expect.any(String), agentId: OTHER_AGENT, day: DAY_ONE, calls: 1, billedSeconds: 7 }
    ])
    expect(new Set(sent.map((report) => report.reportId)).size).toBe(3)
    // Each is the frame the Control Plane decodes: an agent, a day and two numbers under an id, and nothing else.
    for (const report of sent) expect(WebchatVoiceUsageReport.safeParse(report).success).toBe(true)
  })

  it('counts a call on the UTC day it is counted, so a night of use is two reports', () => {
    const { usage, clock, sent } = setup()
    clock.advance(DAY_MS - 1_000)
    usage.add(AGENT, 5)
    clock.advance(2_000)
    usage.add(AGENT, 6)
    expect(sent.map(({ day, calls, billedSeconds }) => ({ day, calls, billedSeconds }))).toEqual([
      { day: DAY_ONE, calls: 1, billedSeconds: 5 },
      { day: '1970-01-02', calls: 1, billedSeconds: 6 }
    ])
  })
})

describe('webchat voice usage — when it is reported', () => {
  it('reports a call at once, without waiting for a timer, so the budget reads it before the next call', () => {
    const { usage, clock, sent } = setup()
    usage.add(AGENT, 10)
    expect(sent).toHaveLength(1)
    clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    expect(sent).toHaveLength(1)

    usage.add(AGENT, 4)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ calls: 1, billedSeconds: 4 })
    expect(sent[1]!.reportId).not.toBe(sent[0]!.reportId)
  })

  it('holds a timer only while something the link did not take waits', () => {
    const { usage, clock, sent, link } = setup()
    usage.add(AGENT, 10)
    expect(clock.pending()).toEqual([])
    link.answer = 'unavailable'
    usage.add(AGENT, 3)
    expect(clock.pending()).toEqual([WEBCHAT_VOICE_USAGE_REPORT_MS])
    link.answer = 'sent'
    clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    expect(sent).toHaveLength(2)
    expect(clock.pending()).toEqual([])
  })

  it('sends what is left when the daemon stops, and arms nothing after', () => {
    const { usage, clock, sent, link } = setup()
    link.answer = 'unavailable'
    usage.add(AGENT, 10)
    link.answer = 'sent'
    usage.stop()
    expect(sent).toEqual([{ reportId: expect.any(String), agentId: AGENT, day: DAY_ONE, calls: 1, billedSeconds: 10 }])
    expect(clock.pending()).toEqual([])
    link.answer = 'unavailable'
    usage.add(AGENT, 3)
    expect(clock.pending()).toEqual([])
  })
})

describe('webchat voice usage — a send that fails', () => {
  it('keeps the additions while the Control Plane is not connected and sends them later', () => {
    const { usage, clock, sent, link } = setup()
    link.answer = 'unavailable'
    usage.add(AGENT, 10)
    clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    usage.add(AGENT, 5)
    usage.add(OTHER_AGENT, 1)
    clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    expect(sent).toHaveLength(0)
    // The outage does not stop the clock: the next minute tries again.
    expect(clock.pending()).toEqual([WEBCHAT_VOICE_USAGE_REPORT_MS])

    link.answer = 'sent'
    clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    const total = (agentId: string) =>
      sent
        .filter((report) => report.agentId === agentId)
        .reduce((sum, report) => ({ calls: sum.calls + report.calls, seconds: sum.seconds + report.billedSeconds }), {
          calls: 0,
          seconds: 0
        })
    expect(total(AGENT)).toEqual({ calls: 2, seconds: 15 })
    expect(total(OTHER_AGENT)).toEqual({ calls: 1, seconds: 1 })
    expect(clock.pending()).toEqual([])
  })

  it('sends a report that did not leave again under the same id, so it is added once', () => {
    const { usage, clock, sent, tried, link } = setup()
    link.answer = 'unavailable'
    usage.add(AGENT, 10)
    clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    link.answer = 'sent'
    clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    expect(tried).toHaveLength(3)
    expect(new Set(tried.map((report) => report.reportId)).size).toBe(1)
    expect(sent).toEqual([tried[0]])
  })

  it('keeps what a stop could not send out of the next report rather than send it twice', () => {
    const { usage, sent, link } = setup()
    link.answer = 'unavailable'
    usage.add(AGENT, 10)
    usage.stop()
    link.answer = 'sent'
    usage.flush()
    expect(sent).toHaveLength(1)
    usage.flush()
    expect(sent).toHaveLength(1)
  })

  it('drops the additions for a Control Plane that takes no report, and one the frame layer refuses', () => {
    const legacy = setup()
    legacy.link.answer = 'unsupported'
    legacy.usage.add(AGENT, 10)
    legacy.clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    // Every clip is dropped the same way, and the log says so once.
    legacy.usage.add(AGENT, 4)
    expect(legacy.lines).toHaveLength(1)
    legacy.link.answer = 'sent'
    legacy.usage.flush()
    expect(legacy.sent).toHaveLength(0)
    expect(legacy.clock.pending()).toEqual([])

    const refused = setup()
    refused.link.answer = new Error('cannot resolve organization')
    refused.usage.add(AGENT, 10)
    refused.usage.add(OTHER_AGENT, 2)
    refused.clock.advance(WEBCHAT_VOICE_USAGE_REPORT_MS)
    // A refused report does not hold the next one back.
    expect(refused.lines).toHaveLength(2)
    expect(refused.lines.join()).not.toContain('cannot resolve organization')
    refused.link.answer = 'sent'
    refused.usage.flush()
    expect(refused.sent).toHaveLength(0)
  })
})
