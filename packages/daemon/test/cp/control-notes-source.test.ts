// The `notes/source/messages` handler (notes.md §7.3): one page of an archived conversation through the bot's connection.
import type { AnyFrame } from '@agentconnect.md/protocol'
import { describe, expect, it, vi } from 'vitest'
import { NOTES_SOURCE_MEDIA_SLICE_BYTES } from '@agentconnect.md/protocol'
import {
  clearHeldNotesMedia,
  notesSourceMessages,
  readNotesSource,
  readNotesSourceMedia
} from '../../src/cp/control/notes-source.js'
import type { ControlWire } from '../../src/cp/control/context.js'
import type { PlatformChannelHistoryPage, PlatformConnection } from '../../src/platforms/contract.js'

const CONVERSATION = 'archive:chat-example-group'
const REQ = { integrationId: 'int-1', conversationId: CONVERSATION }

const PAGE: PlatformChannelHistoryPage = {
  messages: [
    { id: 'm3', sender: 'user-alice', ts: '1764547200000', text: 'see you monday', isBot: false },
    { id: 'm2', sender: 'contact-bob', ts: '1764547100000', text: '', isBot: false, kind: 'image', outside: true },
    { sender: 'bot-1', senderName: 'Helper', ts: '1764547000000', text: 'noted', isBot: true }
  ],
  hasMore: true,
  nextCursor: 'c-2',
  gap: { from: '2026-11-20T00:00:00.000Z', to: '2026-11-22T00:00:00.000Z' }
}

function connection(overrides: Partial<PlatformConnection> = {}) {
  const getChannelHistory = vi.fn(async () => PAGE)
  const getUserProfile = vi.fn(async (id: string) => (id === 'user-alice' ? { id, name: '示例成员' } : { id }))
  const conn = {
    getChannelHistory,
    getUserProfile,
    isArchivedConversation: (id: string) => id.startsWith('archive:'),
    ...overrides
  } as unknown as PlatformConnection
  return { conn, getChannelHistory, getUserProfile }
}

const depsOf = (conn?: PlatformConnection) => ({
  connectionForIntegration: (id: string) => (id === 'int-1' ? conn : undefined)
})

describe('notes/source/messages', () => {
  it('answers a page newest first with names, sender kinds, bodies only for text, the cursor and the gap', async () => {
    const { conn, getChannelHistory, getUserProfile } = connection()
    const page = await readNotesSource(depsOf(conn), { ...REQ, cursor: 'c-1', limit: 20 })
    expect(getChannelHistory).toHaveBeenCalledWith(CONVERSATION, { limit: 20, withMedia: true, cursor: 'c-1' })
    expect(page).toEqual({
      messages: [
        {
          id: 'm3',
          ts: '2025-12-01T00:00:00.000Z',
          senderId: 'user-alice',
          senderName: '示例成员',
          senderKind: 'member',
          kind: 'text',
          text: 'see you monday'
        },
        { id: 'm2', ts: '2025-11-30T23:58:20.000Z', senderId: 'contact-bob', senderKind: 'outside', kind: 'image' },
        {
          id: '1764547000000',
          ts: '2025-11-30T23:56:40.000Z',
          senderId: 'bot-1',
          senderName: 'Helper',
          senderKind: 'bot',
          kind: 'text',
          text: 'noted'
        }
      ],
      nextCursor: 'c-2',
      gap: PAGE.gap
    })
    // Bots are never looked up; a profile without a name leaves it out.
    expect(getUserProfile.mock.calls.map(([id]) => id).sort()).toEqual(['contact-bob', 'user-alice'])
  })

  it('asks for fifty by default and keeps a page that fails a name lookup', async () => {
    const { conn, getChannelHistory } = connection({
      getUserProfile: vi.fn(async () => Promise.reject(new Error('x')))
    })
    const page = await readNotesSource(depsOf(conn), REQ)
    expect(getChannelHistory).toHaveBeenCalledWith(CONVERSATION, { limit: 50, withMedia: true })
    expect('messages' in page && page.messages[0]?.senderName).toBeUndefined()
  })

  it('refuses with a closed code', async () => {
    expect(await readNotesSource(depsOf(undefined), REQ)).toEqual({ refused: 'no_connection' })
    expect(await readNotesSource({}, REQ)).toEqual({ refused: 'no_connection' })
    expect(await readNotesSource(depsOf(connection({ getChannelHistory: undefined }).conn), REQ)).toEqual({
      refused: 'no_archive'
    })
    // A conversation the connection does not call archived is never read through this path.
    const live = connection()
    expect(await readNotesSource(depsOf(live.conn), { ...REQ, conversationId: 'chat-live' })).toEqual({
      refused: 'no_archive'
    })
    expect(live.getChannelHistory).not.toHaveBeenCalled()
    const down = connection({ getChannelHistory: vi.fn(async () => Promise.reject(new Error('fetch failed'))) })
    expect(await readNotesSource(depsOf(down.conn), REQ)).toEqual({ refused: 'unreachable' })
  })

  it('replies on the page frame', async () => {
    const replies: Array<[string, unknown]> = []
    const wire = {
      reply: (_req: AnyFrame, type: string, payload: unknown) => replies.push([type, payload]),
      sendError: vi.fn(),
      emit: vi.fn(),
      log: { warn: vi.fn() }
    } as unknown as ControlWire
    const frame = { id: 'f1', type: 'notes/source/messages', payload: REQ } as unknown as AnyFrame
    notesSourceMessages(frame, depsOf(undefined), wire)
    await vi.waitFor(() => expect(replies).toEqual([['notes/source/messages/page', { refused: 'no_connection' }]]))
  })
})

describe('notes/source/media', () => {
  const MEDIA_REQ = { ...REQ, messageId: 'm2', offset: 0 }
  const bytes = Buffer.alloc(NOTES_SOURCE_MEDIA_SLICE_BYTES + 10, 7)

  it('passes listed media through on a non-text message only', async () => {
    const page: PlatformChannelHistoryPage = {
      messages: [
        { id: 'a', sender: 'u', ts: '1', text: 'x', isBot: false, media: { size: 1, contentType: 'image/png' } },
        {
          id: 'b',
          sender: 'u',
          ts: '2',
          text: '',
          isBot: false,
          kind: 'file',
          media: { size: 3, contentType: 'x/y', name: 'n' }
        }
      ],
      hasMore: false
    }
    const { conn } = connection({ getChannelHistory: vi.fn(async () => page) })
    const read = await readNotesSource(depsOf(conn), REQ)
    expect('messages' in read && read.messages.map((m) => m.media)).toEqual([
      undefined,
      { size: 3, contentType: 'x/y', name: 'n' }
    ])
  })

  it('slices an item, fetching it once for a download’s slices', async () => {
    clearHeldNotesMedia()
    const getArchivedMedia = vi.fn(async () => ({ bytes, contentType: 'image/png' }))
    const { conn } = connection({ getArchivedMedia })
    const first = await readNotesSourceMedia(depsOf(conn), MEDIA_REQ)
    expect(first).toMatchObject({
      size: bytes.length,
      contentType: 'image/png',
      offset: 0,
      nextOffset: NOTES_SOURCE_MEDIA_SLICE_BYTES
    })
    const second = await readNotesSourceMedia(depsOf(conn), { ...MEDIA_REQ, offset: NOTES_SOURCE_MEDIA_SLICE_BYTES })
    expect(second).toMatchObject({ offset: NOTES_SOURCE_MEDIA_SLICE_BYTES })
    expect('content' in second && Buffer.from(second.content, 'base64').length).toBe(10)
    expect(second).not.toHaveProperty('nextOffset')
    expect(getArchivedMedia).toHaveBeenCalledTimes(1)
    expect(getArchivedMedia).toHaveBeenCalledWith(CONVERSATION, 'm2')
  })

  it('refuses with a closed code and never reads a conversation that is not archived', async () => {
    clearHeldNotesMedia()
    expect(await readNotesSourceMedia(depsOf(undefined), MEDIA_REQ)).toEqual({ refused: 'no_connection' })
    const getArchivedMedia = vi.fn(async () => ({ bytes, contentType: 'image/png' }))
    const live = connection({ getArchivedMedia })
    expect(await readNotesSourceMedia(depsOf(live.conn), { ...MEDIA_REQ, conversationId: 'chat-live' })).toEqual({
      refused: 'no_archive'
    })
    expect(getArchivedMedia).not.toHaveBeenCalled()
    expect(await readNotesSourceMedia(depsOf(connection().conn), MEDIA_REQ)).toEqual({ refused: 'no_archive' })
    for (const [code, refused] of [
      ['not_found', 'not_found'],
      ['too_large', 'too_large'],
      ['server_error', 'unreachable']
    ] as const) {
      const failing = connection({
        getArchivedMedia: vi.fn(async () => Promise.reject(Object.assign(new Error('x'), { code })))
      })
      expect(await readNotesSourceMedia(depsOf(failing.conn), MEDIA_REQ)).toEqual({ refused })
    }
  })
})
