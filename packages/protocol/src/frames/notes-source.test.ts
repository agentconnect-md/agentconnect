// `notes/source/messages` (notes.md §7.3).
import { describe, expect, it } from 'vitest'
import {
  EventSession,
  FRAME_SCHEMAS,
  MEETING_TRANSCRIPT_READS_FEATURE,
  NOTES_MEETING_ATTENDEES_FEATURE,
  NOTES_MEETING_ATTENDEES_MAX,
  NOTES_MEETING_FEATURE,
  NOTES_MEETING_RECORDING_FEATURE,
  NOTES_SOURCE_MEETING_PAGE_MAX,
  NOTES_SOURCE_MEDIA_FEATURE,
  NOTES_SOURCE_MEDIA_MAX_BYTES,
  NOTES_SOURCE_MEDIA_SLICE_BYTES,
  NOTES_SOURCE_READS_FEATURE,
  NotesSourceMediaReq,
  NotesSourceMediaSlice,
  NotesSourceMessage,
  NotesSourceMeetingPage,
  NotesSourceMeetingReq,
  NotesSource,
  NotesSourceMessagesPage,
  NotesSourceMessagesReq,
  buildEnvelope,
  decodeCpEnvelope,
  decodeEnvelope,
  encode
} from '../index.js'

describe('notes/source/messages frames', () => {
  it('pins the feature and registers both frames', () => {
    expect(NOTES_SOURCE_READS_FEATURE).toBe('notes-source-reads-v1')
    expect(FRAME_SCHEMAS['notes/source/messages']).toBe(NotesSourceMessagesReq)
    expect(FRAME_SCHEMAS['notes/source/messages/page']).toBe(NotesSourceMessagesPage)
  })

  it('bounds the page size', () => {
    const req = { integrationId: 'int-1', conversationId: 'archive:chat-example-group' }
    expect(NotesSourceMessagesReq.safeParse(req).success).toBe(true)
    expect(NotesSourceMessagesReq.safeParse({ ...req, limit: 100 }).success).toBe(true)
    expect(NotesSourceMessagesReq.safeParse({ ...req, limit: 0 }).success).toBe(false)
    expect(NotesSourceMessagesReq.safeParse({ ...req, limit: 101 }).success).toBe(false)
  })

  it('answers a page or a closed refusal', () => {
    const message = {
      id: 'm1',
      ts: '2026-12-01T00:00:00.000Z',
      senderId: 'user-alice',
      senderKind: 'member',
      kind: 'text',
      text: 'hi'
    }
    expect(NotesSourceMessagesPage.safeParse({ messages: [message], gap: { from: 'a', to: 'b' } }).success).toBe(true)
    expect(NotesSourceMessagesPage.safeParse({ refused: 'no_archive' }).success).toBe(true)
    expect(NotesSourceMessagesPage.safeParse({ refused: 'later' }).success).toBe(false)
    expect(NotesSourceMessagesPage.safeParse({ messages: [{ ...message, senderKind: 'guest' }] }).success).toBe(false)
  })
})

describe('notes/source/media frames', () => {
  it('pins the feature, registers both frames and bounds a slice', () => {
    expect(NOTES_SOURCE_MEDIA_FEATURE).toBe('notes-source-media-v1')
    expect(FRAME_SCHEMAS['notes/source/media']).toBe(NotesSourceMediaReq)
    expect(FRAME_SCHEMAS['notes/source/media/slice']).toBe(NotesSourceMediaSlice)
    const content = Buffer.alloc(NOTES_SOURCE_MEDIA_SLICE_BYTES).toString('base64')
    const slice = { size: NOTES_SOURCE_MEDIA_MAX_BYTES, contentType: 'image/png', offset: 0, content, nextOffset: 1 }
    expect(NotesSourceMediaSlice.safeParse(slice).success).toBe(true)
    expect(NotesSourceMediaSlice.safeParse({ ...slice, size: NOTES_SOURCE_MEDIA_MAX_BYTES + 1 }).success).toBe(false)
    expect(NotesSourceMediaSlice.safeParse({ refused: 'too_large' }).success).toBe(true)
    expect(NotesSourceMediaSlice.safeParse({ refused: 'gone' }).success).toBe(false)
  })

  it('lets a message carry optional media metadata', () => {
    const message = { id: 'm1', ts: 't', senderId: 'u', senderKind: 'member', kind: 'file' }
    expect(NotesSourceMessage.safeParse(message).success).toBe(true)
    const media = { size: 10, contentType: 'application/octet-stream', name: 'plan.pdf' }
    expect(NotesSourceMessage.safeParse({ ...message, media }).success).toBe(true)
    expect(NotesSourceMessage.safeParse({ ...message, media: { ...media, size: 0 } }).success).toBe(false)
  })
})

const AGENT = '00000000-0000-4000-8000-000000000001'
const MEETING = '00000000-0000-4000-8000-0000000000aa'
const INTEGRATION = '00000000-0000-4000-8000-0000000000bb'

describe('NotesSource (notes.md §5, meeting-notetaker.md §6)', () => {
  it('keeps the archive shape and adds the meeting variant with an optional requester', () => {
    const archive = { kind: 'group', integrationId: INTEGRATION, conversationId: 'chat-example-group' }
    expect(NotesSource.parse(archive)).toEqual(archive)
    expect(NotesSource.safeParse({ ...archive, kind: 'direct' }).success).toBe(true)
    expect(NotesSource.safeParse({ ...archive, kind: 'channel' }).success).toBe(false)
    expect(NotesSource.safeParse({ kind: 'group', conversationId: 'c' }).success).toBe(false)

    const meeting = { kind: 'meeting', meetingId: MEETING }
    expect(NotesSource.parse(meeting)).toEqual(meeting)
    const console = { ...meeting, requester: { kind: 'console', userId: 'user-1' } }
    expect(NotesSource.parse(console)).toEqual(console)
    const member = {
      ...meeting,
      requester: { kind: 'member', platform: 'slack', integrationId: INTEGRATION, userId: 'U1' }
    }
    expect(NotesSource.parse(member)).toEqual(member)
    expect(NotesSource.safeParse({ kind: 'meeting', meetingId: 'abc-defg-hij' }).success).toBe(false)
    expect(NotesSource.safeParse({ ...meeting, requester: { kind: 'member', userId: 'U1' } }).success).toBe(false)
  })

  it('carries at most 200 invite addresses of at most 320 characters', () => {
    expect(NOTES_MEETING_ATTENDEES_FEATURE).toBe('notes-meeting-attendees-v1')
    const meeting = { kind: 'meeting', meetingId: MEETING, attendees: ['alice@corp.example.test'] }
    expect(NotesSource.parse(meeting)).toEqual(meeting)
    const many = Array.from({ length: NOTES_MEETING_ATTENDEES_MAX }, (_, index) => `p${index}@corp.example.test`)
    expect(NotesSource.safeParse({ ...meeting, attendees: many }).success).toBe(true)
    expect(NotesSource.safeParse({ ...meeting, attendees: [...many, 'one@corp.example.test'] }).success).toBe(false)
    const long = `${'a'.repeat(320 - '@corp.example.test'.length)}@corp.example.test`
    expect(NotesSource.safeParse({ ...meeting, attendees: [long] }).success).toBe(true)
    expect(NotesSource.safeParse({ ...meeting, attendees: [`a${long}`] }).success).toBe(false)
    expect(NotesSource.safeParse({ ...meeting, attendees: [''] }).success).toBe(false)
  })

  it('rides on event/session either way', () => {
    const base = { sessionId: 's-1', agentId: AGENT, phase: 'start', ts: '2026-12-01T00:00:00.000Z' }
    for (const notesSource of [
      { kind: 'direct', integrationId: INTEGRATION, conversationId: 'user-alice' },
      { kind: 'meeting', meetingId: MEETING, requester: { kind: 'console', userId: 'user-1' } }
    ]) {
      const parsed = EventSession.safeParse({ ...base, notesSource })
      expect(parsed.success, JSON.stringify(parsed.error)).toBe(true)
      if (parsed.success) expect(parsed.data.notesSource).toEqual(notesSource)
    }
  })
})

describe('notes/source/meeting frames', () => {
  const segment = { seq: 1, at: '2026-12-01T09:00:00.000Z', endAt: '2026-12-01T09:00:10.000Z', text: 'hello' }

  it('pins both features and registers both frames', () => {
    expect(NOTES_MEETING_FEATURE).toBe('notes-meeting-v1')
    expect(NOTES_MEETING_RECORDING_FEATURE).toBe('notes-meeting-recording-v1')
    expect(MEETING_TRANSCRIPT_READS_FEATURE).toBe('meeting-transcript-reads-v1')
    expect(FRAME_SCHEMAS['notes/source/meeting']).toBe(NotesSourceMeetingReq)
    expect(FRAME_SCHEMAS['notes/source/meeting/page']).toBe(NotesSourceMeetingPage)
  })

  it('bounds the request', () => {
    const req = { agentId: AGENT, meetingId: MEETING }
    expect(NotesSourceMeetingReq.safeParse(req).success).toBe(true)
    expect(NotesSourceMeetingReq.safeParse({ ...req, limit: NOTES_SOURCE_MEETING_PAGE_MAX }).success).toBe(true)
    expect(NotesSourceMeetingReq.safeParse({ ...req, limit: NOTES_SOURCE_MEETING_PAGE_MAX + 1 }).success).toBe(false)
    expect(NotesSourceMeetingReq.safeParse({ ...req, meetingId: 'abc-defg-hij' }).success).toBe(false)
  })

  it('answers a page with gaps and state, or a refusal', () => {
    const page = {
      segments: [{ ...segment, seq: 2, speaker: 'Alice' }, segment],
      nextCursor: 'c-2',
      gaps: [{ from: '2026-12-01T08:59:00.000Z', to: '2026-12-01T09:00:00.000Z' }],
      state: 'ended',
      title: 'abc-defg-hij 2026-12-01'
    }
    expect(NotesSourceMeetingPage.safeParse(page).success).toBe(true)
    expect(NotesSourceMeetingPage.safeParse({ ...page, state: 'paused' }).success).toBe(false)
    expect(NotesSourceMeetingPage.safeParse({ ...page, segments: [{ ...segment, seq: 0 }] }).success).toBe(false)
    expect(
      NotesSourceMeetingPage.safeParse({ ...page, segments: [{ ...segment, speaker: 'x'.repeat(129) }] }).success
    ).toBe(false)
    expect(NotesSourceMeetingPage.safeParse({ refused: 'not_found' }).success).toBe(true)
  })

  it('round-trips through the codec in both directions', () => {
    const req = { agentId: AGENT, meetingId: MEETING, cursor: 'c-1', limit: 50 }
    const sent = decodeCpEnvelope(encode(buildEnvelope('notes/source/meeting', req, { orgId: 'org-a' })))
    expect(sent.ok && sent.frame.type === 'notes/source/meeting' && sent.frame.payload).toEqual(req)
    const page = { segments: [segment], state: 'in_call' }
    const back = decodeEnvelope(encode(buildEnvelope('notes/source/meeting/page', page, { orgId: 'org-a' })))
    expect(back.ok && back.frame.type === 'notes/source/meeting/page' && back.frame.payload).toEqual(page)
  })
})
