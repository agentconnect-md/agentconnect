import { describe, expect, it } from 'vitest'
import { WEBCHAT_VOICE_USAGE_V1_FEATURE } from '../consts.js'
import { FRAME_SCHEMAS } from '../frame.js'
import { isInstallWideFrameType } from '../frame-scope.js'
import { WEBCHAT_VOICE_USAGE_MAX_CALLS, WebchatVoiceUsageReport } from './telemetry.js'

const report = {
  reportId: '00000000-0000-4000-8000-0000000000aa',
  agentId: '00000000-0000-4000-8000-000000000001',
  day: '2026-07-05',
  calls: 3,
  billedSeconds: 41.5
}

describe('usage/webchat-voice (webchat-voice-input.md §5.2)', () => {
  it('carries an id, one agent, a UTC day and two numbers', () => {
    expect(WEBCHAT_VOICE_USAGE_V1_FEATURE).toBe('webchat-voice-usage-v1')
    expect(FRAME_SCHEMAS['usage/webchat-voice']).toBe(WebchatVoiceUsageReport)
    expect(WebchatVoiceUsageReport.parse(report)).toEqual(report)
    // Org-scoped like every per-agent report: a pool member's envelope names the org its agent map resolves.
    expect(isInstallWideFrameType('usage/webchat-voice')).toBe(false)
  })

  it('refuses an organization, a conversation, a user or any other field beside those', () => {
    for (const extra of [{ orgId: 'example-org' }, { conversationId: 'c1' }, { userId: 'u1' }, { text: 'hello' }])
      expect(WebchatVoiceUsageReport.safeParse({ ...report, ...extra }).success).toBe(false)
  })

  it('refuses a day that is not a calendar date and counts out of range', () => {
    const bad = [
      { ...report, day: '2026-07-05T00:00:00.000Z' },
      { ...report, day: '2026-02-30' },
      { ...report, calls: 0 },
      { ...report, calls: 1.5 },
      { ...report, calls: WEBCHAT_VOICE_USAGE_MAX_CALLS + 1 },
      { ...report, billedSeconds: -1 },
      { ...report, billedSeconds: Number.POSITIVE_INFINITY },
      { ...report, reportId: 'not-a-uuid' },
      { ...report, agentId: 'agent' }
    ]
    for (const payload of bad) expect(WebchatVoiceUsageReport.safeParse(payload).success).toBe(false)
  })
})
