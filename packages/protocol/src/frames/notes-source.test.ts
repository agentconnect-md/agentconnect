// `notes/source/messages` (notes.md §7.3).
import { describe, expect, it } from 'vitest'
import {
  FRAME_SCHEMAS,
  NOTES_SOURCE_MEDIA_FEATURE,
  NOTES_SOURCE_MEDIA_MAX_BYTES,
  NOTES_SOURCE_MEDIA_SLICE_BYTES,
  NOTES_SOURCE_READS_FEATURE,
  NotesSourceMediaReq,
  NotesSourceMediaSlice,
  NotesSourceMessage,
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
