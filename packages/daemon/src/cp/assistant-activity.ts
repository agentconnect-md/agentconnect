// The console's Activity view of an agent (assistant-mode.md §1.7, §5.11), answered from this daemon's store; follow-ups and proposals only in assistant mode.
import {
  ASSISTANT_ACTIVITY_CHECKS_MAX,
  ASSISTANT_ACTIVITY_RESULT_BYTES,
  type AssistantActivityDraft,
  type AssistantActivityErrorReason,
  type AssistantActivityFollowUp,
  type AssistantActivityPermission,
  type AssistantActivityReadReq,
  type AssistantActivityReadResult,
  type AssistantActivitySubsession,
  type AssistantActivityWriteReq,
  type AssistantActivityWriteResult,
  type AssistantDraftChoice
} from '@agentconnect.md/protocol'
import type { Agent } from '../agents/agent-schema.js'
import type { DecisionConversation, DraftDecision } from '../assistant/drafts.js'
import { assistantModeOn } from '../mcp/ops/assistant-items.js'
import { platformMessageIdOf } from '../auto-session/message-id.js'
import {
  isCallCoordinate,
  isSubsessionCoordinate,
  isTaskCoordinate,
  SUBSESSION_COORDINATE_PREFIX
} from '../session/subsession-coordinate.js'
import type { AssistantDraft, AssistantDraftLedger } from '../store/assistant-drafts.js'
import { readCheckedTask, type CheckedTask } from '../assistant/checked-tasks.js'
import type { AssistantItemLedger } from '../store/assistant-items.js'
import type { AssistantWatchTasks } from '../store/assistant-watch-tasks.js'
import type { AssistantCheckLedger } from '../store/assistant-checks.js'
import type { AssistantSubsession, AssistantSubsessionIndex } from '../store/assistant-subsessions.js'
import {
  displayNamesPerScope,
  transcriptChannelKey,
  type SessionRecord,
  type TranscriptSessionScope
} from '../store/local-store.js'
import type { MeetingServiceState } from '../store/meeting-service.js'

/** A refused request → `BAD_PAYLOAD` with `reason` in the error frame's details. */
export class AssistantActivityViolationError extends Error {
  constructor(
    message: string,
    readonly reason: AssistantActivityErrorReason
  ) {
    super(message)
    this.name = 'AssistantActivityViolationError'
  }
}

/** What the view reads and edits; every query is scoped by the agent the request names. */
export interface AssistantActivityStore {
  /** Watch tasks, and the getting-to-know tasks the item ledger keeps, read by their one id. */
  assistantWatchTasks: Pick<AssistantWatchTasks, 'get'>
  assistantItems: Pick<AssistantItemLedger, 'byTaskKey'>
  assistantChecks: Pick<AssistantCheckLedger, 'get' | 'checks'>
  assistantDrafts: Pick<AssistantDraftLedger, 'listPending' | 'get'>
  assistantSubsessions: Pick<AssistantSubsessionIndex, 'list' | 'listForParent' | 'get' | 'threadsOf'>
  callSessionsOf(agentId: string, parentSessionId: string): Promise<SessionRecord[]>
  /** The meeting of a session, which is listed as a task, and when the bot was sent to it. */
  meetingService: Pick<MeetingServiceState, 'sentAt' | 'sessionAt'>
  getSession(key: string): Promise<SessionRecord | undefined>
  getSessionByOutwardId(sessionId: string, agentId?: string): Promise<SessionRecord | undefined>
  getDisplayNames(ids: string[], transportScope?: string | null): Promise<Map<string, string>>
  sessionTextStats(scope: TranscriptSessionScope): Promise<{ count: number; lastEventTimeUs: number | null }>
}

export interface AssistantActivityDeps {
  store(): AssistantActivityStore
  agent(agentId: string): Pick<Agent, 'assistantMode'> | undefined
  now(): number
  /** The draft decision a card click runs, entered from the console; `conversation` binds it to one webchat conversation's proposals. */
  decideDraft(input: {
    agentId: string
    draftId: string
    choice: AssistantDraftChoice
    decider: { userId: string; name: string | null }
    conversation?: DecisionConversation
  }): Promise<DraftDecision>
  /** The `!cancel` core every stop surface shares; true when it interrupted a turn. */
  stopSession(key: string, actor: { userId: string; name?: string }): Promise<boolean>
  /** End a follow-up from the console (assistant-mode.md §5.12); `ended` when it already had. */
  stopFollowUp?(
    agentId: string,
    item: CheckedTask,
    actor: { userId: string; name?: string }
  ): Promise<'stopped' | 'ended'>
  /** Background sub-sessions' permission requests still waiting on a human (assistant-mode.md §5.6), decided through the approval queue. */
  pendingPermissions?(agentId: string): AssistantActivityPermission[]
  /** Make a place's follow-up rows name the sessions that own them now (assistant-mode.md §5.12). */
  settleFollowUpOwners?(agentId: string, place: AssistantPlaceRef): Promise<void>
  /** A bot's transport scope, which a person's name it learned is kept under. */
  transportScopeOf?(integrationId: string): string | undefined
}

/** A place as follow-ups name it. */
export interface AssistantPlaceRef {
  platform: string
  channel: string
  transportScope: string | null
}

/** The seam the CP client dispatches `assistant/activity/*` to. */
export interface AssistantActivity {
  read(req: AssistantActivityReadReq): Promise<AssistantActivityReadResult>
  write(req: AssistantActivityWriteReq): Promise<AssistantActivityWriteResult>
}

// Room for the answer's own fields around its list.
const ANSWER_OVERHEAD_BYTES = 1_024

/** A meeting's session as a task of the conversation that sent the bot (google-meeting-service.md §8.5), read from its session: the index would let the agent message, stop or report it. */
async function callTaskOf(
  store: AssistantActivityStore,
  call: SessionRecord
): Promise<AssistantActivitySubsession | undefined> {
  if (!isCallCoordinate(call.thread) || !call.sessionId || !call.originSessionId) return undefined
  const meeting = await store.meetingService.sessionAt(call.agentId, call.key)
  return {
    sessionId: call.sessionId,
    parentSessionId: call.originSessionId,
    createdAt: iso((meeting && (await store.meetingService.sentAt(call.agentId, meeting.meetingId))) ?? call.updatedAt),
    state: call.state === 'closed' ? 'done' : 'open',
    kind: 'delegated',
    ...(call.title ? { title: call.title } : {})
  }
}

type TaskPosition = Pick<AssistantSubsession, 'createdAt' | 'childSessionKey'>

/** The order `listForParent` reads in, which its cursor continues. */
const newestFirst = (a: TaskPosition, b: TaskPosition): number =>
  b.createdAt - a.createdAt ||
  (a.childSessionKey < b.childSessionKey ? -1 : a.childSessionKey > b.childSessionKey ? 1 : 0)

/** The session of every meeting a conversation sent the bot to, each with its place in that order. */
async function callRowsOf(
  store: AssistantActivityStore,
  agentId: string,
  parentSessionId: string
): Promise<{ at: TaskPosition; task: AssistantActivitySubsession }[]> {
  const calls = await store.callSessionsOf(agentId, parentSessionId)
  const rows = await Promise.all(
    calls.map(async (call) => {
      const task = await callTaskOf(store, call)
      return task ? [{ at: { createdAt: Date.parse(task.createdAt), childSessionKey: call.key }, task }] : []
    })
  )
  return rows.flat()
}

// The console and platform task views read the same scoped rows and follow-up adoption.
export async function readTaskSubsessions(
  store: AssistantActivityStore,
  req: Extract<AssistantActivityReadReq, { operation: 'subsessions' }>,
  assistant: boolean,
  /** Make the place's follow-up rows name their owners first; never for an agent this daemon no longer holds. */
  { settle }: { settle?: AssistantActivityDeps['settleFollowUpOwners'] } = {}
): Promise<Extract<AssistantActivityReadResult, { operation: 'subsessions' }>> {
  const subsessionOf = (row: AssistantSubsession) => taskOf(store, req.agentId, row)
  // Every agent has follow-ups (assistant-mode.md §5.12), so they are listed whatever its mode; a getting-to-know task is assistant mode's.
  const scope = assistant ? {} : { withoutGettingToKnow: true }
  if (!req.parent) {
    const rows = await store.assistantSubsessions.list(req.agentId, req.limit + 1, scope)
    const { kept, trimmed } = withinBudget(await Promise.all(rows.slice(0, req.limit).map(subsessionOf)))
    return {
      operation: 'subsessions',
      subsessions: kept,
      truncated: rows.length > req.limit || trimmed,
      followUps: true
    }
  }
  if (settle && req.parent.cursor === undefined) {
    const rec = await store.getSessionByOutwardId(req.parent.sessionId, req.agentId)
    if (rec?.agentId === req.agentId && !isSubsessionCoordinate(rec.thread))
      await settle(req.agentId, {
        platform: rec.platform,
        channel: rec.channel,
        transportScope: rec.transportScope ?? null
      })
  }
  const after = req.parent.cursor === undefined ? undefined : cursorPosition(req.parent.cursor)
  const rows = await store.assistantSubsessions.listForParent(req.agentId, req.parent.sessionId, {
    limit: req.limit + 1,
    ...(after ? { after } : {}),
    ...scope
  })
  // Calls stand among the index's rows in its own order, so one cursor pages both.
  const listed = [
    ...rows.map((row) => ({ at: row, task: () => subsessionOf(row) })),
    ...(await callRowsOf(store, req.agentId, req.parent.sessionId))
      .filter(({ at }) => !after || newestFirst(after, at) < 0)
      .map(({ at, task }) => ({ at, task: async () => task }))
  ].sort((a, b) => newestFirst(a.at, b.at))
  const page = listed.slice(0, req.limit)
  const { kept, trimmed } = withinBudget(await Promise.all(page.map(({ task }) => task())))
  const last = page[kept.length - 1]?.at
  const more = (listed.length > req.limit || trimmed) && last !== undefined
  return {
    operation: 'subsessions',
    subsessions: kept,
    truncated: more,
    nextCursor: more ? cursorOf(last) : null,
    followUps: true
  }
}

// Only a read of one conversation's tasks or of one task may be answered for an agent this daemon no longer holds.
function heldElsewhere(req: AssistantActivityReadReq): { assistantMode: boolean } | undefined {
  if (req.operation === 'task') return req.heldElsewhere
  return req.operation === 'subsessions' && req.parent ? req.heldElsewhere : undefined
}

export function createAssistantActivity(deps: AssistantActivityDeps): AssistantActivity {
  // Only an agent this daemon holds; true while it is in assistant mode, whose follow-ups and proposals the view adds.
  const admit = (agentId: string): boolean => {
    const agent = deps.agent(agentId)
    if (!agent) throw new AssistantActivityViolationError(`unknown agent "${agentId}"`, 'unknown-agent')
    return assistantModeOn(agent)
  }
  // A proposal changed outside assistant mode is refused, as every write once was.
  const modeOff = (agentId: string): AssistantActivityViolationError =>
    new AssistantActivityViolationError(`agent "${agentId}" is not in assistant mode`, 'assistant-mode-off')
  // Whether the draft is one of the agent's proposals.
  const isProposal = async (store: AssistantActivityStore, agentId: string, draftId: string): Promise<boolean> => {
    const draft = await store.assistantDrafts.get(draftId)
    return draft?.agentId === agentId && draft.action === 'task'
  }
  // The agent's own webchat conversation by its session's outward id; a sub-session's page is none.
  const webchatConversation = async (
    store: AssistantActivityStore,
    agentId: string,
    sessionId: string
  ): Promise<DecisionConversation | undefined> => {
    const rec = await store.getSessionByOutwardId(sessionId, agentId)
    if (rec?.agentId !== agentId || rec.platform !== 'webchat' || isSubsessionCoordinate(rec.thread)) return undefined
    return { platform: rec.platform, channel: rec.channel }
  }
  return {
    async read(req) {
      // A conversation's tasks stay in this store after the agent moved away, so the CP may read them here with the mode it holds.
      const asked = heldElsewhere(req)
      const away = asked && !deps.agent(req.agentId) ? asked : undefined
      const assistant = away ? away.assistantMode : admit(req.agentId)
      const store = deps.store()
      switch (req.operation) {
        // Items became follow-ups (assistant-mode.md §5.12), which the task list carries.
        case 'items':
          return { operation: 'items', items: [], truncated: false }
        case 'item':
          return { operation: 'item', item: null }
        case 'subsessions':
          return readTaskSubsessions(store, req, assistant, away ? {} : { settle: deps.settleFollowUpOwners })
        case 'task': {
          const child = await store.getSessionByOutwardId(req.sessionId, req.agentId)
          const call = child?.agentId === req.agentId ? await callTaskOf(store, child) : undefined
          if (call) return { operation: 'task', task: call }
          const row =
            child?.agentId === req.agentId ? await store.assistantSubsessions.get(req.agentId, child.key) : undefined
          // A task is shown only once it names a conversation, as the list does.
          if (!row || row.parentSessionId === '' || (row.gettingToKnow === true && !assistant))
            return { operation: 'task', task: null }
          return { operation: 'task', task: await taskOf(store, req.agentId, row) }
        }
        case 'drafts': {
          // One webchat conversation's proposals only, none for a session that is not one, and none outside assistant mode.
          const place =
            req.conversation && assistant
              ? await webchatConversation(store, req.agentId, req.conversation.sessionId)
              : undefined
          // Proposals only for a Control Plane that asked: an older one cannot read them.
          const rows =
            req.conversation && !place
              ? []
              : await store.assistantDrafts.listPending(req.agentId, req.limit + 1, deps.now(), {
                  tasks: assistant && req.proposals === true,
                  ...(place ? { place } : {})
                })
          const page = rows.slice(0, req.limit)
          // Each approver is named as their own bot knows them.
          const scopeOf = (d: AssistantDraft) =>
            d.approver?.integrationId ? deps.transportScopeOf?.(d.approver.integrationId) : undefined
          const names = await displayNamesPerScope(
            store,
            page.flatMap((d) => (d.approver?.userId ? [{ id: d.approver.userId, transportScope: scopeOf(d) }] : []))
          )
          const titles = new Map<string, string | null>()
          for (const draft of page) {
            // A proposal names its follow-up or getting-to-know task by that task's key.
            const taskKey = draft.proposal?.itemId
            if (taskKey && !titles.has(taskKey))
              titles.set(taskKey, (await checkedTaskOf(store, req.agentId, taskKey))?.title ?? null)
          }
          const { kept, trimmed } = withinBudget(page.map((draft) => draftOf(draft, names(scopeOf(draft)), titles)))
          // Permission requests only for a Control Plane that asked, as proposals are, and never with one conversation's proposals.
          const permissions =
            req.permissions === true && !req.conversation ? (deps.pendingPermissions?.(req.agentId) ?? []) : undefined
          return {
            operation: 'drafts',
            drafts: kept,
            truncated: rows.length > req.limit || trimmed,
            ...(permissions ? { permissions } : {})
          }
        }
      }
    },

    async write(req) {
      const assistant = admit(req.agentId)
      const store = deps.store()
      switch (req.operation) {
        // Items became follow-ups, which the console stops instead.
        case 'delete-item':
          return { operation: 'delete-item', found: false }
        case 'decide-draft': {
          // Bound to one webchat conversation: a session that is not one has no proposal to decide.
          const { conversation: bound, ...decide } = req
          if (!assistant && (bound || (await isProposal(store, req.agentId, req.draftId)))) throw modeOff(req.agentId)
          const conversation = bound ? await webchatConversation(store, req.agentId, bound.sessionId) : undefined
          if (bound && !conversation)
            return { operation: 'decide-draft', result: 'not-found', status: null, failure: null }
          const decision = await deps.decideDraft({ ...decide, ...(conversation ? { conversation } : {}) })
          return { operation: 'decide-draft', ...decision, failure: clipText(decision.failure, 1_000) }
        }
        case 'stop-subsession': {
          // Only a sub-session this agent's index holds, so the console's stop reaches no other session.
          const child = await store.getSessionByOutwardId(req.sessionId, req.agentId)
          const row = child ? await store.assistantSubsessions.get(req.agentId, child.key) : undefined
          if (!child || !row) return { operation: 'stop-subsession', result: 'not-found' }
          const { userId, name } = req.actor
          const actor = { userId, ...(name ? { name } : {}) }
          // A follow-up's Stop ends it (assistant-mode.md §5.12), not just its check.
          if (row.mode === 'watch') {
            const item = await checkedTaskOf(store, req.agentId, row.childSessionKey)
            if (!item || !deps.stopFollowUp) return { operation: 'stop-subsession', result: 'not-found' }
            const ended = await deps.stopFollowUp(req.agentId, item, actor)
            return { operation: 'stop-subsession', result: ended === 'stopped' ? 'stopped' : 'not-running' }
          }
          const result = await stopIndexedSubsession(row, deps.stopSession, actor)
          return { operation: 'stop-subsession', result }
        }
        case 'stop-follow-up': {
          // Only while its row names the conversation the Control Plane checked the caller against, so no other place's follow-up ends.
          const item = await checkedTaskOf(store, req.agentId, req.followUpId)
          const row = item ? await store.assistantSubsessions.get(req.agentId, item.taskKey) : undefined
          if (!item || row?.mode !== 'watch' || row.parentSessionId !== req.parentSessionId || !deps.stopFollowUp)
            return { operation: 'stop-follow-up', result: 'not-found' }
          const { userId, name } = req.actor
          const ended = await deps.stopFollowUp(req.agentId, item, { userId, ...(name ? { name } : {}) })
          return { operation: 'stop-follow-up', result: ended === 'stopped' ? 'stopped' : 'not-running' }
        }
      }
    }
  }
}

/** A follow-up or a getting-to-know task by its one id, the task key. */
const checkedTaskOf = (
  store: AssistantActivityStore,
  agentId: string,
  taskKey: string
): Promise<CheckedTask | undefined> =>
  readCheckedTask({ watchTasks: store.assistantWatchTasks, items: store.assistantItems }, agentId, taskKey)

/** The Stop every surface shares (assistant-mode.md §5.8): an indexed sub-session's current turn, only while it is open. */
export async function stopIndexedSubsession(
  row: Pick<AssistantSubsession, 'childSessionKey' | 'state'>,
  stopSession: AssistantActivityDeps['stopSession'],
  actor: { userId: string; name?: string }
): Promise<'stopped' | 'not-running'> {
  if (row.state !== 'open') return 'not-running'
  return (await stopSession(row.childSessionKey, actor)) ? 'stopped' : 'not-running'
}

/** One indexed task as the list and the single read carry it: its session once it exists, its kind, and a follow-up's own fields. */
async function taskOf(
  store: AssistantActivityStore,
  agentId: string,
  row: AssistantSubsession
): Promise<AssistantActivitySubsession> {
  const child = await store.getSession(row.childSessionKey)
  const base = {
    sessionId: child?.agentId === agentId ? (child.sessionId ?? null) : null,
    parentSessionId: row.parentSessionId,
    createdAt: iso(row.createdAt)
  }
  if (row.mode === 'watch') {
    const item = await checkedTaskOf(store, agentId, row.childSessionKey)
    const followUp = item ? await followUpOf(store, row, item) : undefined
    const ended = followUp?.status === 'done' || followUp?.status === 'stopped'
    return {
      ...base,
      state: ended ? 'done' : 'open',
      kind: 'follow-up',
      ...(followUp ? { followUp } : {}),
      ...(row.shownThread ? { shownThreadId: row.shownThread } : {})
    }
  }
  const threads = await store.assistantSubsessions.threadsOf(agentId, row.childSessionKey)
  const replies = child?.agentId === agentId ? await repliesOf(store, agentId, child) : undefined
  const openedFor = row.openedFor ? platformMessageIdOf(row.openedFor.messageId) : undefined
  return {
    ...base,
    // A sub-session whose failure report is still on its way has ended, as `failed` shows.
    state: row.state === 'reporting' ? 'failed' : row.state,
    kind: isTaskCoordinate(coordinateOf(row.childSessionKey)) ? 'approved-proposal' : 'delegated',
    // The task's own account (auto-session-mode.md §6.7), read here and passed through by the Control Plane, which keeps none of it.
    ...(row.title ? { title: row.title } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.summary && row.summaryUpdatedAt !== undefined ? { summaryUpdatedAt: iso(row.summaryUpdatedAt) } : {}),
    ...(row.background ? { background: row.background } : {}),
    ...(threads.length > 0 ? { threaded: true } : {}),
    ...replies,
    ...(openedFor ? { openedForMessageId: openedFor } : {})
  }
}

/** A task's replies (auto-session-mode.md §10): every message after the one it was opened with, its people's and its own. */
async function repliesOf(
  store: AssistantActivityStore,
  agentId: string,
  child: SessionRecord
): Promise<Pick<AssistantActivitySubsession, 'replies' | 'lastReplyAt'>> {
  const { count, lastEventTimeUs } = await store.sessionTextStats({
    agentId,
    sessionKey: child.key,
    transcriptChannel: transcriptChannelKey(child.channel, child.transportScope),
    coordinate: child.thread
  })
  const replies = count - 1
  // None yet reads as absent, as from a daemon that does not count them.
  if (replies < 1 || lastEventTimeUs === null) return {}
  return { replies, lastReplyAt: new Date(lastEventTimeUs / 1000).toISOString() }
}

/** A follow-up as the task list carries it: its id, state, next check and newest finished checks. */
async function followUpOf(
  store: AssistantActivityStore,
  row: AssistantSubsession,
  item: CheckedTask
): Promise<AssistantActivityFollowUp> {
  const state = await store.assistantChecks.get(item.agentId, item.taskKey)
  const open = item.status === 'active' || item.status === 'waiting'
  const status: AssistantActivityFollowUp['status'] = !open
    ? item.status === 'done'
      ? 'done'
      : 'stopped'
    : row.state === 'open'
      ? 'checking'
      : state?.stopped
        ? 'paused'
        : 'waiting'
  const checks = await store.assistantChecks.checks(item.agentId, item.taskKey, ASSISTANT_ACTIVITY_CHECKS_MAX + 1)
  return {
    // Its one id, which a console Stop sends back (`stop-follow-up`).
    id: item.taskKey,
    title: item.title,
    doneWhen: item.doneWhen,
    status,
    // A getting-to-know task waits for the scheduled-check slot, not a time it set (assistant-mode.md §5.13).
    nextCheck:
      open && !item.gettingToKnow && (item.nextAt ?? item.comeBackAt) !== null
        ? iso((item.nextAt ?? item.comeBackAt)!)
        : null,
    // One that happens once at that time: it comes back to its conversation, or posts its fixed text.
    ...(item.comeBackAt !== null
      ? { once: item.remindText !== undefined ? ('remind' as const) : ('do' as const) }
      : {}),
    ...(item.gettingToKnow ? { gettingToKnow: true } : {}),
    // What it watches and what started each check (assistant-mode.md §5.14).
    ...(item.watch
      ? {
          watch: {
            url: item.watch.url,
            target: item.watch.target,
            state: item.watch.state,
            reason: item.watch.reason
          }
        }
      : {}),
    recentChecks: checks
      .filter((check) => check.endedAt !== null && check.observation !== null)
      .slice(0, ASSISTANT_ACTIVITY_CHECKS_MAX)
      .map((check) => ({
        at: iso(check.startedAt),
        observation: check.observation!,
        reported: check.reported,
        ...(check.startedBy ? { startedBy: check.startedBy } : {}),
        ...(check.events.length > 0 ? { events: check.events } : {})
      }))
  }
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** The child key's coordinate, from its reserved prefix on. */
const coordinateOf = (key: string): string | undefined => {
  const at = key.indexOf(`:${SUBSESSION_COORDINATE_PREFIX}`)
  return at >= 0 ? key.slice(at + 1) : undefined
}

/** Where a page of one conversation's sub-sessions ends, in a form only this module reads back. */
const cursorOf = (row: TaskPosition): string =>
  Buffer.from(JSON.stringify([row.createdAt, row.childSessionKey]), 'utf8').toString('base64url')

function cursorPosition(cursor: string): { createdAt: number; childSessionKey: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (Array.isArray(value) && Number.isSafeInteger(value[0]) && typeof value[1] === 'string' && value.length === 2)
      return { createdAt: value[0] as number, childSessionKey: value[1] }
  } catch {
    // Falls through to the refusal below.
  }
  throw new AssistantActivityViolationError('the task page cursor is not one this daemon issued', 'bad-cursor')
}

const clipText = (text: string | null, max: number): string | null =>
  text === null ? null : [...text].slice(0, max).join('')

// A display name is a platform's to choose; the wire bounds it.
const clip = (name: string | null): string | null => clipText(name, 256)

function draftOf(
  draft: AssistantDraft,
  names: Map<string, string>,
  titles: Map<string, string | null>
): AssistantActivityDraft {
  // A webchat place has no integration to name: its people decide on the conversation's page.
  const inConversation = draft.approver?.kind === 'place' && draft.approver.integrationId === ''
  const approver = inConversation ? null : draft.approver
  const proposal = draft.proposal
  return {
    id: draft.id,
    kind: draft.kind,
    target: {
      platform: draft.target.platform,
      integrationId: draft.target.integrationId || null,
      channel: draft.target.channel,
      thread: draft.target.thread,
      name: clip(draft.destination.name),
      dm: draft.targetDm,
      external: draft.targetExternal
    },
    text: draft.text,
    approver: approver
      ? {
          // A proposal carded in its own place is approved by people there, which the wire names as a conversation.
          kind: approver.kind === 'member' ? 'member' : 'conversation',
          integrationId: approver.integrationId,
          channel: approver.channel,
          userId: approver.userId,
          consoleUserId: approver.consoleUserId,
          name: approver.userId ? clip(names.get(approver.userId) ?? null) : null
        }
      : null,
    ...(proposal
      ? {
          proposal: {
            sentence: proposal.sentence,
            why: proposal.why,
            // An offer acts on no task; the wire needs an id, so it names itself, with no title for the console to show.
            itemId: proposal.itemId ?? draft.id,
            itemTitle: proposal.itemId === null ? null : (titles.get(proposal.itemId) ?? null),
            ...(proposal.followUp
              ? {
                  followUp: {
                    title: proposal.followUp.title,
                    doneWhen: proposal.followUp.doneWhen,
                    nextCheck: proposal.followUp.nextCheck === null ? null : iso(proposal.followUp.nextCheck),
                    ...(proposal.followUp.watch ? { watch: proposal.followUp.watch } : {})
                  }
                }
              : {})
          }
        }
      : {}),
    ...(inConversation ? { inConversation } : {}),
    createdAt: iso(draft.createdAt),
    expiresAt: iso(draft.expiresAt)
  }
}

/** Keeps entries in order while the answer stays inside the wire budget. */
function withinBudget<T>(entries: readonly T[]): { kept: T[]; trimmed: boolean } {
  const kept: T[] = []
  let used = ANSWER_OVERHEAD_BYTES
  for (const entry of entries) {
    used += Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
    if (used > ASSISTANT_ACTIVITY_RESULT_BYTES) return { kept, trimmed: true }
    kept.push(entry)
  }
  return { kept, trimmed: false }
}
