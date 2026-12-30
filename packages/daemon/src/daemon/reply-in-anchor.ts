// A schedule's or webhook's anchor post that shows how its run ended: the answer, "nothing to report", or the failure.
import type { MessageGateway } from '../mcp/ops/context.js'
import type { NormalizedMessage } from '../messages/normalized.js'
import { isNoResponseBody } from '../session/no-response.js'

export type AnchorGateway = Partial<Pick<MessageGateway, 'editPost' | 'deletePost'>>
type Log = { info(message: string): void; warn(message: string): void; debug(message: string): void }

/** A message the run posted in the anchor's thread, with the reply footer it carries and whether it addresses anyone. */
export interface ThreadPost {
  ts: string
  text: string
  footer?: unknown[]
  addressesAnyone?: boolean
}

export type RunOutcome =
  { kind: 'answered'; answer: string; lastThreadPost?: ThreadPost } | { kind: 'failed'; notice: string }

type AnchorEdit = { text: string; moves?: ThreadPost } | { staysBecause: string }

/** Edit a fire's anchor to how its run ended; returns the thread message whose answer moved there, now deleted. */
export async function showOutcomeInAnchor(
  gateway: AnchorGateway | undefined,
  msg: NormalizedMessage,
  agentId: string,
  outcome: RunOutcome,
  log: Log
): Promise<ThreadPost | undefined> {
  const anchor = msg.transcriptTs
  if (!msg.replyInAnchor || !anchor || !gateway?.editPost) return undefined
  const where = `trigger anchor ${msg.channel}/${anchor}`

  const edit = anchorEdit(msg, outcome)
  if ('staysBecause' in edit) {
    log.info(`${where}: the answer ${edit.staysBecause}, so it stays in the thread`)
    return undefined
  }

  // An answer moving up takes its footer along, which stays on the final message (product-conventions.md).
  const footer = edit.moves?.footer
  const options = { agentAuthorId: agentId, ...(footer ? { trailingBlocks: footer } : {}) }
  const edited = await gateway.editPost(msg.channel, anchor, edit.text, options).catch(() => false)
  if (!edited) {
    log.warn(`${where}: could not show the run's outcome in it`)
    return undefined
  }

  if (!edit.moves) return undefined
  const deleted = await gateway.deletePost?.(msg.channel, edit.moves.ts).catch(() => false)
  if (deleted) return edit.moves
  log.debug(`${where}: its thread keeps the answer`)
  return undefined
}

/** The anchor's new text and the thread message it makes redundant, or why the answer must stay in the thread. */
function anchorEdit(msg: NormalizedMessage, outcome: RunOutcome): AnchorEdit {
  if (outcome.kind === 'failed') return { text: outcome.notice }

  const answer = outcome.answer.trim()
  if (!answer || isNoResponseBody(answer)) return { text: `${msg.anchorTitle ?? 'This run'}: nothing to report` }

  const post = outcome.lastThreadPost
  if (!post || post.ts === msg.transcriptTs) return { text: answer }
  // A last thread message that is not the whole answer means the thread had to split it.
  if (post.text.trim() !== answer) return { staysBecause: 'spans several thread messages' }
  // Only the thread message carries the response's recipients, which the anchor cannot take over.
  if (post.addressesAnyone) return { staysBecause: 'addresses someone' }
  return { text: answer, moves: post }
}
