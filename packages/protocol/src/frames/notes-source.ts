import { z } from 'zod'

// A notes page's source conversation (notes.md §7.3): C→D REQ → REP, read through the bot's connection and stored nowhere.

/** Advertised by a daemon that answers `notes/source/messages`; the CP never sends the frame to one without it. */
export const NOTES_SOURCE_READS_FEATURE = 'notes-source-reads-v1'

export const NOTES_SOURCE_PAGE_MAX = 100
export const NOTES_SOURCE_PAGE_DEFAULT = 50

/** C→D REQ: one page of the conversation a notes artifact records, newest first. */
export const NotesSourceMessagesReq = z.object({
  integrationId: z.string().min(1).max(128),
  conversationId: z.string().min(1).max(512),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.number().int().min(1).max(NOTES_SOURCE_PAGE_MAX).optional()
})
export type NotesSourceMessagesReq = z.infer<typeof NotesSourceMessagesReq>

export const NotesSourceSenderKind = z.enum(['member', 'outside', 'bot'])
export type NotesSourceSenderKind = z.infer<typeof NotesSourceSenderKind>

/** One message: `text` only when `kind` is `text`; any other kind carries no body. */
export const NotesSourceMessage = z.object({
  id: z.string().min(1).max(512),
  ts: z.string().min(1).max(64),
  senderId: z.string().max(512),
  senderName: z.string().max(512).optional(),
  senderKind: NotesSourceSenderKind,
  kind: z.string().min(1).max(32),
  text: z.string().optional()
})
export type NotesSourceMessage = z.infer<typeof NotesSourceMessage>

/** Why the daemon could not read the source: no connection for the integration, a connection serving no archive for it, or a server it could not reach. */
export const NotesSourceRefusal = z.enum(['no_connection', 'no_archive', 'unreachable'])
export type NotesSourceRefusal = z.infer<typeof NotesSourceRefusal>

/** D→C REP: a page, or a closed refusal. */
export const NotesSourceMessagesPage = z.union([
  z.object({
    messages: z.array(NotesSourceMessage).max(NOTES_SOURCE_PAGE_MAX),
    nextCursor: z.string().min(1).max(2048).optional(),
    gap: z.object({ from: z.string(), to: z.string() }).optional()
  }),
  z.object({ refused: NotesSourceRefusal })
])
export type NotesSourceMessagesPage = z.infer<typeof NotesSourceMessagesPage>
