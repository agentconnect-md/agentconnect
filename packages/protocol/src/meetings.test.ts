import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  AgentMeetingsSetting,
  AgentMeetingsSpec,
  COMPUTER_MEETING_TOOLS,
  MeetingAudio,
  MeetingSpokenName,
  MeetingStartArgs,
  MeetingStatus,
  answersInMeetings,
  computerMeetingTool,
  meetUrl,
  parseMeetCode
} from './meetings.js'
import { z } from 'zod'
import {
  ComputerChannelTokenClaims,
  signComputerChannelToken,
  verifyComputerChannelToken
} from './computer-channel-token.js'
import { ComputerChannelGrantRequest } from './frames/computer-channel.js'
import { AgentSpec } from './frames/agent.js'
import { ComputerCapabilitiesSchema } from './frames/computer.js'

const MEETING = '00000000-0000-4000-8000-0000000000aa'
const COMPUTER = '00000000-0000-4000-8000-000000000001'

describe('parseMeetCode (meeting-notetaker.md §3)', () => {
  it('accepts a Meet link or a bare code and returns the lower-case code', () => {
    for (const input of [
      'abc-defg-hij',
      ' ABC-DEFG-HIJ ',
      'https://meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij/',
      'https://MEET.Google.com/ABC-defg-hij',
      'https://meet.google.com/abc-defg-hij?authuser=0&hs=1',
      'https://meet.google.com/abc-defg-hij#later',
      'https://meet.google.com:443/abc-defg-hij'
    ]) {
      expect(parseMeetCode(input), input).toBe('abc-defg-hij')
    }
  })

  it('refuses any other host, scheme, path or code shape', () => {
    for (const input of [
      '',
      'abc-defg-hi',
      'abcd-efg-hij',
      'abc-defg-hij1',
      'abc_defg_hij',
      'http://meet.google.com/abc-defg-hij',
      'https://meet.google.com.example.test/abc-defg-hij',
      'https://example.test/abc-defg-hij',
      'https://evil.example/https://meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij/extra',
      'https://meet.google.com/lookup/abc-defg-hij',
      'https://meet.google.com/',
      'https://meet.google.com:8443/abc-defg-hij',
      'https://user@meet.google.com/abc-defg-hij',
      'javascript:alert(1)//abc-defg-hij'
    ]) {
      expect(parseMeetCode(input), input).toBeNull()
    }
  })

  it('rebuilds the only URL a browser opens', () => {
    expect(meetUrl('abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij')
    expect(() => meetUrl('https://meet.google.com/abc-defg-hij')).toThrow()
  })
})

describe('the Meetings setting and spec', () => {
  it('defaults notes on and refuses unknown fields, a bad location or a multi-line name', () => {
    expect(AgentMeetingsSetting.parse({ enabled: true, location: { kind: 'daemon' } })).toEqual({
      enabled: true,
      location: { kind: 'daemon' },
      notes: true
    })
    expect(
      AgentMeetingsSetting.parse({
        enabled: false,
        location: { kind: 'computer', computerId: COMPUTER },
        displayName: '  Notetaker  ',
        notes: false
      }).displayName
    ).toBe('Notetaker')
    expect(AgentMeetingsSetting.safeParse({ enabled: true, location: null, extra: 1 }).success).toBe(false)
    expect(AgentMeetingsSetting.safeParse({ enabled: true, location: { kind: 'computer' } }).success).toBe(false)
    expect(AgentMeetingsSetting.safeParse({ enabled: true, location: null, displayName: 'a\nb' }).success).toBe(false)
    expect(AgentMeetingsSetting.safeParse({ enabled: true, location: null, displayName: 'x'.repeat(65) }).success).toBe(
      false
    )
  })

  it('rides the agent spec as value, null or absent', () => {
    const base = AgentSpec.parse({ name: 'a', runtime: 'claude' })
    expect(base.meetings).toBeUndefined()
    expect(AgentSpec.parse({ name: 'a', runtime: 'claude', meetings: null }).meetings).toBeNull()
    const meetings = { location: { kind: 'daemon' as const }, displayName: 'Agent', notes: true }
    expect(AgentSpec.parse({ name: 'a', runtime: 'claude', meetings }).meetings).toEqual(meetings)
    expect(AgentMeetingsSpec.safeParse({ ...meetings, location: null }).success).toBe(false)
  })
})

describe('computer-meeting-v1', () => {
  it('names four tools with their argument and result schemas', () => {
    expect(COMPUTER_MEETING_TOOLS.map((tool) => tool.name)).toEqual([
      'meeting_start',
      'meeting_state',
      'meeting_leave',
      'meeting_audio'
    ])
    expect(computerMeetingTool('meeting_record')).toBeUndefined()
    expect(computerMeetingTool('meeting_state')?.args.safeParse({ meetingId: MEETING }).success).toBe(true)
    expect(MeetingStartArgs.safeParse({ meetingId: MEETING, code: 'abc-defg-hij', displayName: 'Agent' }).success).toBe(
      true
    )
    // The desktop gets a parsed code, never a URL to open.
    expect(
      MeetingStartArgs.safeParse({
        meetingId: MEETING,
        code: 'https://meet.google.com/abc-defg-hij',
        displayName: 'Agent'
      }).success
    ).toBe(false)
    expect(
      MeetingStatus.parse({ meetingId: MEETING, state: 'failed', reason: 'admit_timeout', attempts: 1 })
    ).toMatchObject({ state: 'failed', reason: 'admit_timeout' })
    expect(MeetingStatus.safeParse({ meetingId: MEETING, state: 'failed', reason: 'nope', attempts: 1 }).success).toBe(
      false
    )
  })

  it('reads audio after a seq: at most three Ogg chunks, settled captions, and final', () => {
    const audio = computerMeetingTool('meeting_audio')!
    expect(audio.args.safeParse({ meetingId: MEETING, after: 0 }).success).toBe(true)
    expect(audio.args.safeParse({ meetingId: MEETING, after: -1 }).success).toBe(false)
    expect(audio.args.safeParse({ meetingId: MEETING, after: 1.5 }).success).toBe(false)
    expect(audio.args.safeParse({ meetingId: MEETING, after: 0, cursor: 'x' }).success).toBe(false)
    const chunk = (seq: number) => ({
      seq,
      startedAt: '2026-12-15T10:00:00.000Z',
      durationMs: 10_000,
      mime: 'audio/ogg',
      data: Buffer.from('OggS').toString('base64')
    })
    const reply = {
      meetingId: MEETING,
      chunks: [chunk(1), chunk(2), chunk(4)],
      captions: [{ at: '2026-12-15T10:00:01.000Z', speaker: 'Ada', text: 'Hello everyone' }],
      captionsAfter: '2026-12-15T10:00:20.000Z',
      final: false
    }
    expect(MeetingAudio.parse(reply)).toEqual(reply)
    expect(MeetingAudio.safeParse({ ...reply, chunks: [...reply.chunks, chunk(5)] }).success).toBe(false)
    expect(MeetingAudio.safeParse({ ...reply, chunks: [chunk(0)] }).success).toBe(false)
    expect(MeetingAudio.safeParse({ ...reply, chunks: [{ ...chunk(1), mime: 'audio/wav' }] }).success).toBe(false)
    expect(
      MeetingAudio.safeParse({ ...reply, captions: [{ ...reply.captions[0], speaker: 'x'.repeat(129) }] }).success
    ).toBe(false)
    expect(
      MeetingStatus.parse({ meetingId: MEETING, state: 'failed', reason: 'transcription_failed', attempts: 1 })
    ).toMatchObject({
      reason: 'transcription_failed'
    })
  })

  it('is reported by a Computer heartbeat as an optional capability', () => {
    expect(ComputerCapabilitiesSchema.parse({}).meeting).toBeUndefined()
    expect(ComputerCapabilitiesSchema.parse({ meeting: true }).meeting).toBe(true)
  })

  it('takes an optional meetingId on the channel grant request', () => {
    const request = { computerId: COMPUTER, agentId: COMPUTER, sessionId: 's1' }
    expect(ComputerChannelGrantRequest.parse(request)).toEqual(request)
    expect(ComputerChannelGrantRequest.parse({ ...request, meetingId: MEETING }).meetingId).toBe(MEETING)
    expect(ComputerChannelGrantRequest.safeParse({ ...request, meetingId: 'abc-defg-hij' }).success).toBe(false)
  })
})

describe('the channel token meeting claim', () => {
  const key = randomBytes(32)
  const now = 1_760_000_000_000
  const claims: ComputerChannelTokenClaims = {
    aud: 'mcp',
    cmp: COMPUTER,
    kid: '1759999950000',
    iat: now,
    exp: now + 120_000,
    ses: 'sess-1',
    agt: '00000000-0000-4000-8000-0000000000bb',
    mode: 'control'
  }
  const verify = (token: string) =>
    verifyComputerChannelToken(token, { aud: 'mcp', computerId: COMPUTER, key: () => key, now: now + 1000 })

  it('round-trips with and without a meeting', () => {
    expect(verify(signComputerChannelToken(claims, key))).toEqual(claims)
    expect(verify(signComputerChannelToken(claims, key))).not.toHaveProperty('mtg')
    expect(verify(signComputerChannelToken({ ...claims, mtg: MEETING }, key))).toEqual({ ...claims, mtg: MEETING })
  })

  it('is refused on any other audience', () => {
    const relay = { aud: 'relay' as const, cmp: COMPUTER, kid: claims.kid, iat: now, exp: now + 60_000 }
    expect(() => signComputerChannelToken({ ...relay, mtg: MEETING }, key)).toThrow()
  })

  it('is dropped by a verifier that predates it, which then reads an ordinary token', () => {
    const token = signComputerChannelToken({ ...claims, mtg: MEETING }, key)
    const older = z.object(ComputerChannelTokenClaims.shape).omit({ mtg: true }).strip()
    const payload: unknown = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString())
    expect(older.parse(payload)).toEqual(claims)
  })
})

describe('the name an agent answers to in a meeting', () => {
  it('trims the name and takes 2 to 40 characters with a letter, on one line', () => {
    expect(MeetingSpokenName.parse('  Nova  ')).toBe('Nova')
    for (const name of ['小助', 'R2', 'é'.repeat(40)]) expect(MeetingSpokenName.safeParse(name).success).toBe(true)
    for (const name of ['', 'N', '42', 'é'.repeat(41), 'Nova\nHelper', 'Nova\u2028Helper'])
      expect(MeetingSpokenName.safeParse(name).success).toBe(false)
  })

  it('is asked only of an agent on Claude Code or Codex', () => {
    for (const runtime of ['claude-acp', 'claude', 'codex-acp', 'codex']) expect(answersInMeetings(runtime)).toBe(true)
    for (const runtime of ['gemini', '', null, undefined]) expect(answersInMeetings(runtime)).toBe(false)
  })
})
