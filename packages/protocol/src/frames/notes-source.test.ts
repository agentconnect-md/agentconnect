// `notes/source/messages` (notes.md §7.3).
import { describe, expect, it } from 'vitest'
import {
  EventSession,
  FRAME_SCHEMAS,
  NOTES_SOURCE_MEDIA_FEATURE,
  NOTES_SOURCE_MEDIA_MAX_BYTES,
  NOTES_SOURCE_MEDIA_SLICE_BYTES,
  NOTES_SOURCE_READS_FEATURE,
  NotesSourceMediaReq,
  NotesSourceMediaSlice,
  NotesSourceMessage,
  NotesSource,
  NotesSourceMessagesPage,
  NotesSourceMessagesReq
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

describe('NotesSource (notes.md §5)', () => {
  it('keeps the archive shape, and still takes a session of the first notetaker', () => {
    const archive = { kind: 'group', integrationId: INTEGRATION, conversationId: 'chat-example-group' }
    expect(NotesSource.parse(archive)).toEqual(archive)
    expect(NotesSource.safeParse({ ...archive, kind: 'direct' }).success).toBe(true)
    expect(NotesSource.safeParse({ ...archive, kind: 'channel' }).success).toBe(false)
    expect(NotesSource.safeParse({ kind: 'group', conversationId: 'c' }).success).toBe(false)

    // An older daemon's requester and attendees are dropped.
    const meeting = { kind: 'meeting', meetingId: MEETING }
    const requester = { kind: 'console', userId: 'user-1' }
    expect(NotesSource.parse({ ...meeting, requester, attendees: ['alice@corp.example.test'] })).toEqual(meeting)
    expect(NotesSource.safeParse({ kind: 'meeting', meetingId: 'abc-defg-hij' }).success).toBe(false)
  })

  it('rides on event/session either way', () => {
    const base = { sessionId: 's-1', agentId: AGENT, phase: 'start', ts: '2026-12-01T00:00:00.000Z' }
    for (const notesSource of [
      { kind: 'direct', integrationId: INTEGRATION, conversationId: 'user-alice' },
      { kind: 'meeting', meetingId: MEETING }
    ]) {
      const parsed = EventSession.safeParse({ ...base, notesSource })
      expect(parsed.success, JSON.stringify(parsed.error)).toBe(true)
      if (parsed.success) expect(parsed.data.notesSource).toEqual(notesSource)
    }
  })
})
