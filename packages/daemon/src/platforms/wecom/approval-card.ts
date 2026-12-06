// WeCom's approval-card facet: a button card answered by a tap, replaced under a tap's req_id, since WeCom updates a card only within 5 s of one.
import { randomBytes } from 'node:crypto'
import { WECOM_PLATFORM } from '@agentconnect.md/protocol'
import type {
  ApprovalCardAsk,
  ApprovalCardDraft,
  ApprovalCardFacet,
  ApprovalCardHandle,
  ApprovalCardOrphan,
  ApprovalCardPlace,
  ApprovalCardSettlement,
  SubsessionAsker,
  SubsessionNoticeView
} from '../approval-card.js'
import {
  approvalMark,
  orphanMark,
  subsessionAskerText,
  subsessionSettledText,
  subsessionWaitText,
  TURN_NOTICE_TEXT,
  turnNoticeSettledText
} from '../approval-card.js'
import type { ElicitCardHost, ElicitCardTurn } from '../elicit-card.js'
import { clampTo, permCommandText, permToolLabel, type SubsessionNoticeOutcome } from '../../slack/render.js'
import type { WeComQuestionPort } from './connection.js'
import type { WeComTurnState } from './turn-output.js'

// Advised caps of a template card (path 101032): the title at 26 characters, and a button's text kept short as the question card keeps it.
const TITLE_CAP = 26
// A button card holds at most 6 buttons and its second-level text is advised at 112 characters (path 101032).
const MAX_BUTTONS = 6
const TEXT_CAP = 112
const OPTION_CAP = 20
const NOTICE_TEXT_CAP = 4_000
// The approval card's own task-id prefix, so a tap on it is never read as a question card's.
const TASK_ID = /^aca-([\w-]{1,64})$/
const BUTTON_KEY = /^o(\d{1,2})$/

/** A card or notice not yet sent: a template card with its task id, or Markdown for a notice WeCom cannot edit. */
export type WeComApprovalDraft =
  | { kind: 'card'; taskId: string; card: Record<string, unknown> }
  | { kind: 'settled'; card: (taskId: string) => Record<string, unknown> }
  | { kind: 'text'; text: string }

/** The task id of the approval card for `requestId`. */
export function weComApprovalTaskId(requestId: string): string {
  return `aca-${requestId}`
}

/** The request an approval card's task id names; undefined for any other card. */
export function weComApprovalRequest(taskId: string | undefined): string | undefined {
  return taskId === undefined ? undefined : TASK_ID.exec(taskId)?.[1]
}

/** The option position a tapped button's key names; undefined for a key that names none. */
export function weComApprovalOption(key: string | undefined): number | undefined {
  const match = key === undefined ? null : BUTTON_KEY.exec(key)
  return match ? Number(match[1]) : undefined
}

function askerLine(asker: SubsessionAsker): string {
  return `${subsessionAskerText(asker.agentName, asker.title, clampTo)} is asking for permission.`
}

// The card's second-level text: who asks where it is not the turn's own agent, the tool, then its command.
function requestText(ask: Pick<ApprovalCardAsk, 'params' | 'subsession' | 'context'>): string {
  const context = ask.context
    ? `${clampTo(ask.context.agentName, 40)} is waiting on an approval${ask.context.requesterName ? ` for ${clampTo(ask.context.requesterName, 40)}` : ''}.`
    : ''
  const command = permCommandText(ask.params)
  const parts = [ask.subsession ? askerLine(ask.subsession) : context, permToolLabel(ask.params), command]
  return clampTo(parts.filter(Boolean).join('\n'), TEXT_CAP)
}

/** Button labels: an empty name reads as its position, and names alike once clipped are told apart by a number, since keys are positions. */
export function weComApprovalLabels(names: readonly string[]): string[] {
  const clipped = names.map((name, i) => clampTo(name, OPTION_CAP) || `Option ${i + 1}`)
  if (new Set(clipped).size === clipped.length) return clipped
  return names.map((name, i) => clampTo(`${i + 1}. ${name.trim() || `Option ${i + 1}`}`, OPTION_CAP))
}

/** The card a stale tap replaces, once nothing on this daemon knows its request. */
export function weComApprovalStaleCard(taskId: string): Record<string, unknown> {
  return { card_type: 'text_notice', main_title: { title: '⏳ No longer pending' }, task_id: taskId }
}

/** The live card: the request, then one button per option whose key is its position; null only past the button cap core already gates on. */
export function weComApprovalCard(ask: ApprovalCardAsk): WeComApprovalDraft | null {
  const options = ask.params.options
  if (!options.length || options.length > MAX_BUTTONS || !/^[\w-]{1,64}$/.test(ask.requestId)) return null
  const labels = weComApprovalLabels(options.map((o) => o.name))
  const taskId = weComApprovalTaskId(ask.requestId)
  return {
    kind: 'card',
    taskId,
    card: {
      card_type: 'button_interaction',
      main_title: { title: '🔒 Permission requested' },
      sub_title_text: requestText(ask),
      button_list: labels.map((text, i) => ({ text, key: `o${i}` })),
      task_id: taskId
    }
  }
}

/** The card that replaces a settled one for every viewer: the outcome as its title, the request below, and no button. */
export function weComApprovalSettledCard(taskId: string, settled: ApprovalCardSettlement): Record<string, unknown> {
  return {
    card_type: 'text_notice',
    main_title: { title: clampTo(`${approvalMark(settled.allowed)} ${settled.text}`, TITLE_CAP) },
    sub_title_text: requestText(settled),
    task_id: taskId
  }
}

function port(conn: unknown): Partial<WeComQuestionPort> | undefined {
  return conn as Partial<WeComQuestionPort> | undefined
}

// A notice has no task id WeCom knows, so it gets one of its own that core keeps as the handle.
function noticeId(): string {
  return `acn-${randomBytes(6).toString('hex')}`
}

async function deliver(conn: unknown, channel: string, draft: WeComApprovalDraft): Promise<string | undefined> {
  const p = port(conn)
  if (draft.kind === 'card') return (await p?.sendQuestionCard?.(channel, draft.card)) ? draft.taskId : undefined
  if (draft.kind !== 'text') return undefined
  return (await p?.sendText?.(channel, draft.text)) ? noticeId() : undefined
}

export const weComApprovalCards: ApprovalCardFacet = {
  platform: WECOM_PLATFORM,
  maxOptions: MAX_BUTTONS,
  // No tellPrivately: WeCom has nowhere private to tell one member in a group, so core hands a refusal back to the tap's connection.

  build(ask: ApprovalCardAsk): ApprovalCardDraft | null {
    return weComApprovalCard(ask)
  },

  settled(settled: ApprovalCardSettlement): ApprovalCardDraft {
    return { kind: 'settled', card: (taskId) => weComApprovalSettledCard(taskId, settled) } satisfies WeComApprovalDraft
  },

  notice(asker: SubsessionAsker): ApprovalCardDraft {
    const who = subsessionAskerText(asker.agentName, asker.title, clampTo)
    const text = `🔒 ${who} is waiting for permission. Ask an Agent editor to allow it from the Agent or Session page. ${subsessionWaitText(asker.waitHours)}\n${asker.sessionUrl}`
    return { kind: 'text', text: clampTo(text, NOTICE_TEXT_CAP) } satisfies WeComApprovalDraft
  },

  noticeSettled(view: SubsessionNoticeView, outcome: SubsessionNoticeOutcome): ApprovalCardDraft {
    const line = subsessionSettledText(subsessionAskerText(view.agentName, view.title, clampTo), outcome, (s) =>
      clampTo(s, 60)
    )
    return { kind: 'text', text: line } satisfies WeComApprovalDraft
  },

  turnNotice(): ApprovalCardDraft {
    return { kind: 'text', text: TURN_NOTICE_TEXT } satisfies WeComApprovalDraft
  },

  turnNoticeSettled(outcome: SubsessionNoticeOutcome): ApprovalCardDraft {
    return { kind: 'text', text: turnNoticeSettledText(outcome, (s) => clampTo(s, 60)) } satisfies WeComApprovalDraft
  },

  orphaned(row: ApprovalCardOrphan): ApprovalCardDraft {
    const by = row.resolvedByName ? ` by ${clampTo(row.resolvedByName, 60)}` : ''
    return {
      kind: 'settled',
      card: (taskId) => ({
        card_type: 'text_notice',
        main_title: { title: clampTo(`${orphanMark(row.status)} ${row.status}${by}`, TITLE_CAP) },
        sub_title_text: clampTo(row.command, TEXT_CAP),
        task_id: taskId
      })
    } satisfies WeComApprovalDraft
  },

  // Sent proactively, not under the turn's req_id: the answer stream holds that one.
  async send(host: ElicitCardHost, turn: ElicitCardTurn, draft: ApprovalCardDraft): Promise<string | undefined> {
    const state = host.turnState(turn) as WeComTurnState
    if (!state.conn) return undefined
    return await host.postCardSerialized(turn, async () => {
      // The answer so far is closed above the card, so what the agent writes after it reads below it.
      await state.stream?.seal()
      return await deliver(state.conn, state.channel, draft as WeComApprovalDraft)
    })
  },

  async post(conn: unknown, place: ApprovalCardPlace, draft: ApprovalCardDraft): Promise<string | undefined> {
    return await deliver(conn, place.channel, draft as WeComApprovalDraft)
  },

  // A card closes under a tap inside WeCom's window, else at its next tap; a notice cannot be edited, so it stays as posted.
  rewrite(handle: ApprovalCardHandle, draft: ApprovalCardDraft): void {
    const ts = handle.ts
    const d = draft as WeComApprovalDraft
    if (ts === undefined || d.kind !== 'settled' || weComApprovalRequest(ts) === undefined) return
    void port(handle.conn)
      ?.closeQuestionCard?.(ts, handle.channel, d.card(ts))
      .catch(() => false)
  }
}
