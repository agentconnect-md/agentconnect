import {
  NOTES_SOURCE_PAGE_DEFAULT,
  type AnyFrame,
  type NotesSourceMessage,
  type NotesSourceMessagesPage,
  type NotesSourceMessagesReq
} from '@agentconnect.md/protocol'
import type { PlatformChannelHistoryMessage, PlatformConnection } from '../../platforms/contract.js'
import type { ControlHandler } from './context.js'

export interface NotesSourceControlDeps {
  /** The live connection of an integration's bot on this daemon, if it holds one. */
  connectionForIntegration?: (integrationId: string) => PlatformConnection | undefined
}

// The history port's epoch-millisecond times as ISO; any other form passes as given.
const isoOf = (ts: string) => (/^\d{1,16}$/.test(ts) ? new Date(Number(ts)).toISOString() : ts)

const senderKindOf = (m: PlatformChannelHistoryMessage) => (m.isBot ? 'bot' : m.outside ? 'outside' : 'member')

/** Each sender's display name, from the read or else the connection's profile; a failed lookup leaves the name out. */
async function senderNames(
  conn: PlatformConnection,
  messages: readonly PlatformChannelHistoryMessage[]
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  for (const m of messages) if (m.senderName) names.set(m.sender, m.senderName)
  const unnamed = [...new Set(messages.filter((m) => !m.isBot && !names.has(m.sender)).map((m) => m.sender))]
  const profiles = await Promise.allSettled(unnamed.map((id) => conn.getUserProfile(id)))
  profiles.forEach((answer, i) => {
    const name = answer.status === 'fulfilled' ? answer.value.name : undefined
    if (name && name !== unnamed[i]) names.set(unnamed[i]!, name)
  })
  return names
}

/** Read one page of an archived conversation for the console's notes page; nothing of it is kept. */
export async function readNotesSource(
  deps: NotesSourceControlDeps,
  req: NotesSourceMessagesReq
): Promise<NotesSourceMessagesPage> {
  const conn = deps.connectionForIntegration?.(req.integrationId)
  if (!conn) return { refused: 'no_connection' }
  if (!conn.getChannelHistory || conn.isArchivedConversation?.(req.conversationId) !== true)
    return { refused: 'no_archive' }
  const limit = req.limit ?? NOTES_SOURCE_PAGE_DEFAULT
  let page
  try {
    page = await conn.getChannelHistory(req.conversationId, {
      limit,
      ...(req.cursor ? { cursor: req.cursor } : {})
    })
  } catch {
    return { refused: 'unreachable' }
  }
  const read = page.messages.slice(0, limit)
  const names = await senderNames(conn, read)
  const messages = read.map((m): NotesSourceMessage => {
    const kind = m.kind ?? 'text'
    const name = names.get(m.sender)
    return {
      id: m.id ?? m.ts,
      ts: isoOf(m.ts),
      senderId: m.sender,
      ...(name ? { senderName: name } : {}),
      senderKind: senderKindOf(m),
      kind,
      ...(kind === 'text' ? { text: m.text } : {})
    }
  })
  return {
    messages,
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    ...(page.gap ? { gap: page.gap } : {})
  }
}

export const notesSourceMessages: ControlHandler<NotesSourceControlDeps> = (frame: AnyFrame, deps, wire) => {
  Promise.resolve()
    .then(() => readNotesSource(deps, frame.payload as NotesSourceMessagesReq))
    .then((page) => wire.reply(frame, 'notes/source/messages/page', page))
    .catch((err) =>
      wire.sendError(frame.id, 'INTERNAL', `notes/source/messages failed: ${(err as Error).message}`, false)
    )
}
