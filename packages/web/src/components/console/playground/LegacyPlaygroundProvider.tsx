'use client'

// Ephemeral playground sessions live here (not persisted by the Control Plane).
// Lifting this state above the routes — into a provider mounted by the console
// shell — keeps a live sandbox conversation alive while you navigate between
// routes. Each playground session mints a short-lived token through the CP, then
// owns ONE webchat WebSocket to the relay. The agent's reply streams back as
// structured events which we fold into the session's `steps` for the transcript
// view.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import {
  agentLabel,
  CHAT_SOURCE_NAME,
  isGitWorkspace,
  type Agent,
  type ElicitAnswerValue,
  type FillCardAnswer,
  type FillCardBody,
  type ElicitFieldSpec,
  type Session,
  type SessionImage,
  type SessionStep
} from '@/lib/data'
import type {
  McpAppCard,
  McpAppOutcome,
  McpAppRpc,
  McpAppRpcResult,
  TaskLinkFacts,
  WebchatFileAttachment,
  WebchatPromptSuggestion
} from '@agentconnect.md/protocol'
import { useTranslations } from 'next-intl'
import { useConsoleData } from '@/lib/data-context'
import {
  webchatWsUrl,
  webchatSessionWsUrl,
  addWebchatConversationAgent,
  removeWebchatConversationAgent,
  fmtCountCompact,
  fmtCost,
  ApiError,
  type SessionMessageDto
} from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { randomUuid } from '@/lib/random-uuid'
import { forgetQueuedTurn, noteQueuedTurn, renewUnsentLife } from '@/lib/unsent-queued-turns'
import { resolveRoster, typedMentionIds, wireMentions } from '@/lib/conversation-addressing'
import { leadingCommandToken } from '@/components/console/runtime-command-menu'
import { sessionAfterModelSelection } from '@/lib/session-runtime-controls'
import { type LiveRetireRead, retireLiveOverlay } from '@/lib/session-transcript'
import { publishImageState, type SharedImageState, type WebchatImageUpdate } from '@/lib/shared-image'
import { applyImageUpdateToSteps, upsertImageStep } from '@/lib/shared-image-steps'
import {
  acceptWebchatDone,
  acceptWebchatOutput,
  bindWebchatTurn,
  createWebchatCursor,
  webchatCursorHasGap,
  WEBCHAT_CONNECT_FAILED,
  type OrderedWebchatCursor,
  type OrderedWebchatResult
} from '@/lib/webchat-stream'
import {
  admitsLane,
  cursorKeyFor as cursorKeyForLanes,
  laneAgentId,
  laneKey,
  lanesOf as lanesOfLanes,
  threadLiveSteps
} from '@/lib/webchat-lanes'
import { createWebchatDeltaBuffer, type WebchatDeltaBuffer } from '@/lib/webchat-delta-buffer'
import { createWebchatStallWatch, type WebchatStallWatch } from '@/lib/webchat-stall-watch'
import { filesMarker, type ComposerFile } from '@/lib/webchat-file'
import { VOICE_CALL_TIMEOUT_MS, voiceOutcome, type VoiceClip, type VoiceOutcome } from '@/lib/webchat-voice'
import { WEBCHAT_UPLOADS_FEATURE } from '@/lib/shared-file'
import { applyPendingShare } from '@/lib/session-share'
import {
  newSessionNotice,
  newSessionVerdict,
  type NewSessionVerdict
} from '@/components/console/composer-control-commands'
import type { PlaygroundData, QueuedTurn, WebchatRuntimeConfig } from './contract'
export type { QueuedTurn } from './contract'

/** How long a view's forwarded request waits for its answer. A settled card's RPC may never be
 *  answered at all — the daemon has stopped serving that bridge — so the frame is told plainly
 *  rather than left spinning on a promise nothing will resolve. */
const APP_RPC_TIMEOUT_MS = 30_000
// How long `/new` waits for the daemon's verdict before saying it could not.
const NEW_SESSION_TIMEOUT_MS = 15_000

// Synthetic playground session ids start with `pg_`; real CP session ids do not.
// The prefix lets the provider tell the two apart without extra bookkeeping.
const PG_PREFIX = 'pg_'
// A thread's lane never reads as a playground's `pg_` id, so its steps live with any adopted conversation's.
const LANE_PREFIX = 'lane:'
const NO_STEPS: SessionStep[] = []
const NO_QUEUE: QueuedTurn[] = []
const suggestionKey = (id: string, thread?: string): string => `${id}\u0000${thread ?? ''}`
// A thread's lane: its own socket to the conversation `id` names (webchat-threads.md §6.3).
const laneId = (id: string, root: string): string => `${LANE_PREFIX}${root}:${id}`
const NO_FILES: ComposerFile[] = []
const WEBCHAT_RECONNECT_BASE_MS = 500
const WEBCHAT_RECONNECT_MAX_MS = 4_000
const WEBCHAT_RECONNECT_MAX_ATTEMPTS = 6
const liveStepClock = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit'
})
const liveSessionClock = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit'
})

function liveStepTime(): string {
  return liveStepClock.format(new Date())
}

function liveActivityStamp(): Pick<Session, 'lastActivityAt' | 'time'> {
  const now = new Date()
  return { lastActivityAt: now.toISOString(), time: liveSessionClock.format(now) }
}

function newPlaygroundSessionId(agentId: string): string {
  return `${PG_PREFIX}${agentId}_${randomUuid()}`
}

// A step on its way in: a producer may omit `turnId` (a locally-pushed warning has no stream
// turn) — `stampStep` mints one, so every step that reaches state carries a durable turn identity.
type UnstampedStep = Omit<SessionStep, 'turnId'> & { turnId?: string }

function stampStep(step: UnstampedStep, observedAtMs = Date.now()): SessionStep {
  return {
    ...step,
    // The single choke point every live step passes through, so it is the one place that
    // guarantees `turnId`: keep the wire/user turnId when present, else mint one. A minted id is
    // per-step (a standalone warning is its own trivial turn); real multi-step agent turns always
    // arrive with the wire turnId, so this never splits one.
    turnId: step.turnId ?? `local:${randomUuid()}`,
    time: step.time ?? liveStepTime(),
    observedAtMs: step.observedAtMs ?? observedAtMs
  }
}

/** Drop this lane's live-only wait notice — streamed output IS the wait ending, so the line must go.
 *  A STANDING notice is not a wait (a declined ask, a refused answer) and survives: retiring it
 *  would delete the only thing the reader was ever told about that question. */
/** The playground conversation the daemon made `realId` of. */
function pgSessionByRealId(sessions: Record<string, Session>, realId: string): Session | undefined {
  return Object.values(sessions).find((session) => session.realSessionId === realId)
}

function dropWaitNotices(steps: SessionStep[], agentId: string | undefined, turnId: string): SessionStep[] {
  const waiting = (s: SessionStep): boolean =>
    s.kind === 'notice' && !s.standing && (s.agentId ?? undefined) === agentId && s.turnId === turnId
  return steps.some(waiting) ? steps.filter((s) => !waiting(s)) : steps
}

const Ctx = createContext<PlaygroundData | null>(null)

/** One live webchat socket per playground session. */
interface Conn {
  ws?: WebSocket
  features?: readonly string[]
  ready: Promise<WebSocket>
  conversationId?: string
  closing?: boolean
  reconnectTimer?: number
  /** The verified participants an attach probe asks; unset until the socket is verified. */
  probeIds?: string[]
}

// A live socket's re-probe runs at most this often, so a stream it cannot attach does not probe on every activity.
const ATTACH_REPROBE_MS = 1000
// How often a turn this tab cannot stream is re-probed until a verdict says it ended.
const UNSTREAMED_REPROBE_MS = 5000

/** A reply event as it arrives from the relay (mirrors protocol WebchatEvent). */
type WebchatEvent =
  | { kind: 'message'; text: string; segmentId?: string; postId?: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool_call'; toolCallId: string; title: string; status: string }
  | { kind: 'tool_update'; toolCallId: string; status: string; title?: string }
  | { kind: 'session_info'; title: string }
  | { kind: 'superseded'; generation: number }
  | { kind: 'notice'; text: string; standing?: boolean }
  | { kind: 'plan'; entries: { content: string; status: string; priority?: string }[] }
  | {
      kind: 'elicitation'
      requestId: string
      message: string
      options: { value: string; label: string }[]
      multi?: { minItems?: number; maxItems?: number }
      text?: { minLength?: number; maxLength?: number; pattern?: string; format?: string }
      number?: { integer?: boolean; minimum?: number; maximum?: number }
      defaultValue?: string | number | boolean | string[]
      fields?: ElicitFieldSpec[]
      url?: string
    }
  | {
      kind: 'elicitation_resolved'
      requestId: string
      outcome: 'accepted' | 'dismissed' | 'cancelled' | 'completed'
      label?: string
    }
  | ({ kind: 'app' } & McpAppCard)
  | {
      kind: 'capability_request'
      requestId: string
      generation: number
      summary: string
      reason: string
      link: string
    }
  | {
      kind: 'capability_request_resolved'
      requestId: string
      status: 'completed' | 'declined' | 'expired' | 'withdrawn'
      text: string
    }
  | { kind: 'app_template'; appId: string; seq: number; chunk: string }
  | { kind: 'app_resolved'; appId: string; outcome: McpAppOutcome }
  | { kind: 'app_rpc_result'; appId: string; callId: string; outcome: McpAppRpcResult }
  | { kind: 'transcribe_result'; callId: string; outcome: unknown }
  | { kind: 'fill_request'; card: FillCardBody }
  | { kind: 'fill_resolved'; requestId: string; outcome: NonNullable<FillCardBody['resolved']> }
  | ({ kind: 'image'; postId: string; at: number; text: string } & SharedImageState)

/** The session status snapshot carried in a relay `rd/chat` WebchatOutput payload
 *  (mirrors protocol WebchatStatus). Partial: context/cost stream live, token
 *  totals land at turn end. */
type WebchatStatus = {
  runtime?: string
  model?: string
  effort?: string
  permissionMode?: string
  fastMode?: boolean
  contextUsed?: number
  contextSize?: number
  totalTokens?: number
  costAmount?: number
  costCurrency?: string
  models?: string[]
  efforts?: string[]
  permissionModes?: string[]
  fastModeAvailable?: boolean
  steerable?: boolean
  sessionId?: string
}

type WebchatOutput = {
  turnId: string
  /** Streaming participant (multi-agent conversations). Absent from an older
   *  daemon ⇒ the conversation's sole agent. */
  agentId?: string
  index: number
  event?: WebchatEvent
  status?: WebchatStatus
  /** The thread this answer streams in (webchat-threads.md §8). */
  thread?: string
}

type WebchatDone = {
  turnId: string
  agentId?: string
  lastIndex?: number
  stopReason?: string
  error?: string
  thread?: string
}

/** One completed conversation post (mirrors protocol WebchatPost). Only rendered here
 *  when its frame carries `initiator: 'agent'` (#753) — a user-authored post's reply
 *  already streamed live via output/done and would double-render otherwise. */
type WebchatPost = {
  postId: string
  author: { kind: 'user'; user?: string } | { kind: 'agent'; agentId: string }
  text: string
  /** A shared image the agent published; rendered as one card per postId whatever its copy. */
  image?: Omit<SharedImageState, 'download'>
  /** A coordinator's link to a task, drawn as the task's card. */
  taskLink?: TaskLinkFacts
  taskReply?: import('@agentconnect.md/protocol').TaskReplyFacts
  /** The thread it is posted in. */
  thread?: string
}

/** One roster entry from the relay `ready` frame. */
type WebchatParticipant = { agentId: string; primary?: boolean }

/** The reader's IANA time zone, which every agent reasons in; omitted when the browser names none. */
function browserTimeZone(): { timeZone?: string } {
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return timeZone ? { timeZone } : {}
  } catch {
    return {}
  }
}

/** A steer on the wire (see sendSteer): its send args for a requeue, its frame for a reconnect re-send. */
type PendingSteer = {
  agentId: string
  text: string
  conversationId?: string
  seq: number
  frame: string
  /** The socket this frame last went out on — a reconnect re-sends it once per new socket. */
  sentOn?: WebSocket
  /** Went out more than once: a verdict may describe a delivery an earlier socket already made. */
  resent?: boolean
  /** The daemon admitted it as its own turn while an older lane was still open here: that lane's
   *  retirement opens this turn's lane and resumes it (see openAcceptedSteerLane). */
  acceptedAsTurn?: boolean
  acceptedAgentId?: string
}

export function PlaygroundProvider({ children }: { children: ReactNode }) {
  const t = useTranslations('Platforms')
  const { refreshSessions } = useConsoleData()
  const [pgSessions, setPgSessions] = useState<Record<string, Session>>({})
  // Live tail for adopted webchat sessions (real CP ids). Kept apart from `pgSessions`
  // so an adopted session still renders from its authoritative CP row + fetched history,
  // with only the turns sent this visit layered on top.
  const [wcSteps, setWcSteps] = useState<Record<string, SessionStep[]>>({})
  // Composer buffer + in-flight flag are PER session id: the provider keeps several
  // conversations live at once (each streams in the background across route changes),
  // so a single global would let one session disable/clear another's composer.
  // Drafts live OUTSIDE React state on purpose: a keystroke must not invalidate
  // the provider context (that re-renders every consumer, including the whole
  // session transcript). Composers subscribe per-session via usePgDraft().
  const pgDrafts = useRef<Record<string, string>>({})
  const pgDraftListeners = useRef(new Set<() => void>())
  const [pgImageBy, setPgImageBy] = useState<Record<string, SessionImage>>({})
  const [pgFilesBy, setPgFilesBy] = useState<Record<string, ComposerFile[]>>({})
  const [pgBusyBy, setPgBusyBy] = useState<Record<string, boolean>>({})
  // Messages sent while a turn was still streaming, oldest first per session id.
  const [pgQueueBy, setPgQueueBy] = useState<Record<string, QueuedTurn[]>>({})
  // Synchronous mirror of pgQueueBy — pgSend's queue-or-send decision cannot
  // read state: when a turn ends, busyRef clears at once but the queue head is
  // dispatched by a passive effect, and a send landing in that gap would jump
  // ahead of messages already shown as queued. Every pgQueueBy write updates
  // this ref in the same tick.
  const pgQueueRef = useRef<Record<string, QueuedTurn[]>>({})
  // Each lane's conversation socket and thread, kept from its first use so nothing reads them from the lane id's shape.
  const threadLanes = useRef<Map<string, { owner: string; root: string }>>(new Map())
  const laneFor = (id: string, root: string): string => {
    const lane = laneId(id, root)
    threadLanes.current.set(lane, { owner: id, root })
    return lane
  }
  // The conversation socket itself and every lane of it.
  const lanesAndOwner = (id: string): string[] => [
    id,
    ...[...threadLanes.current].filter(([, lane]) => lane.owner === id).map(([lane]) => lane)
  ]
  // This provider starts with an empty queue, so any send storage still lists was left unsent; a layout effect, ahead of the views' own.
  useLayoutEffect(() => renewUnsentLife(), [])
  const conns = useRef<Map<string, Conn>>(new Map())
  const conversationIds = useRef<Map<string, string>>(new Map())
  // Continuation lanes → the CP session their sockets mint for through the session-target token route.
  const sessionTargets = useRef<Map<string, string>>(new Map())
  // Creation-time or relay-verified roster per session id (primary first).
  const rosterAgentIds = useRef<Map<string, string[]>>(new Map())
  // The in-flight send's requested turnId — lets an accepted ack from a
  // participant the client did NOT explicitly lane (a resumed conversation
  // where the relay applied the all-participants default) create its stream
  // lane lazily instead of dropping the reply.
  const pendingTurnIds = useRef<Map<string, string>>(new Map())
  // A composer send's text by `${id}\n${turnId}`, put back in the composer when its turn fails without any output.
  const composerTurns = useRef<Map<string, string>>(new Map())
  // Turns (`${id}\n${turnId}`) that streamed anything, so a failure after real work does not refill the composer.
  const answeredTurns = useRef<Set<string>>(new Set())
  // Messages sent INTO a running turn (#1847), per session id → turnId. Their ack and terminal
  // `done` settle here instead of opening a lane: the running turn's own lane carries the reply.
  const steerTurns = useRef<Map<string, Map<string, PendingSteer>>>(new Map())
  // Composer send order across steers and queued messages — a refused steer is restored where it was sent.
  const sendSeq = useRef(0)
  // Whether the session's live turn accepts steering — from the daemon's status frame.
  const steerableRef = useRef<Record<string, boolean>>({})
  // The in-flight turn's wire frame per session id: a socket that drops between `send` and the ack leaves it in limbo (it may never have reached a daemon), so the reconnect re-sends it once — same turnId, an already-admitted copy is refused `busy` and we attach to its stream — instead of only resuming a stream that may not exist.
  const pendingTurnFrames = useRef<
    Map<string, { turnId: string; frame: string; relayTargets: boolean; resentOn?: WebSocket; attaching?: Set<string> }>
  >(new Map())
  // Lanes that already COMPLETED for the in-flight turn (done applied, cursor
  // removed), per session id. With done-before-ack ordering the trailing ack
  // must not re-admit an empty cursor for a finished participant — it would
  // never receive another terminal frame and wedge the busy state. Reset on
  // each send (one in-flight turn per session).
  const finishedTurnLanes = useRef<Map<string, { turnId: string; agents: Set<string> }>>(new Map())
  // Lanes a reload reattached to a live turn: the reply post frame names the post their replayed steps retire by.
  const coldAttached = useRef<Map<string, { turnId: string; postId?: string; done?: boolean }>>(new Map())
  // Participant display names per session id, mirrored in a ref: the socket's
  // message handlers are closures captured when the socket opened — often the
  // same tick openPlayground staged the session — so state-based lookups there
  // would read a stale snapshot and stamp every step without a name.
  const rosterNames = useRef<Map<string, Map<string, string>>>(new Map())
  // Per-participant daemon session ids (conversation id → agentId → acp sessionId),
  // from each lane's status frames. The session row's `realSessionId` only tracks
  // the PRIMARY participant (applyStatus fences the rest out), but every member
  // owns its own daemon session — a member's tool step must carry ITS session so
  // the on-demand tool-body read targets the daemon that recorded the call.
  const agentSessionIds = useRef<Map<string, Map<string, string>>>(new Map())
  // One ordering cursor per stream LANE — a multi-agent turn runs one lane per
  // targeted participant (webchat-multi-agents.md §5.3); keys from lib/webchat-lanes.ts.
  const streamCursors = useRef<Map<string, OrderedWebchatCursor<WebchatOutput, WebchatDone>>>(new Map())
  const reconnectAttempts = useRef<Map<string, number>>(new Map())
  // The thread each turn was sent in, and each stream turn whose frames answer in one, keyed by `id\nturnId`.
  const turnThreads = useRef<Map<string, string>>(new Map())
  // Continued sessions whose page draws threads, so a message sent in one stays out of the main timeline.
  const threadedTargets = useRef<Set<string>>(new Set())
  const streamThreads = useRef<Map<string, string>>(new Map())
  // What each session's relay announced in its `ready` frame.
  const [relayFeaturesBy, setRelayFeaturesBy] = useState<Record<string, readonly string[]>>({})
  // An open socket can still lose frames (a relay↔daemon gap), so a busy stream that stalls or holds a hole resumes itself.
  const stallResumeRef = useRef<(id: string) => void>(() => undefined)
  const stallWatchRef = useRef<WebchatStallWatch | null>(null)
  if (!stallWatchRef.current) stallWatchRef.current = createWebchatStallWatch((id) => stallResumeRef.current(id))
  const stallWatch = stallWatchRef.current
  // Lanes with a watchdog/resync resume in flight: an outage or another tab's newer resume answers it, never a lost stream.
  const stallResumes = useRef<Set<string>>(new Set())
  // Standalone set_* operations cannot bind until the first daemon session exists.
  // Keep only fields the user actually touched and attach them atomically to the turn.
  const stagedRuntime = useRef<Map<string, WebchatRuntimeConfig>>(new Map())
  const stagedWorktree = useRef<Map<string, boolean>>(new Map())
  const busyRef = useRef<Record<string, boolean>>({})
  const closingAll = useRef(false)
  const pendingDials = useRef(new Map<string, () => void>())
  /** A `new_session` awaiting its verdict, by session id; a later request supersedes an earlier one. */
  const newSessionCalls = useRef(new Map<string, (verdict: NewSessionVerdict) => void>())
  /** MCP App view RPCs awaiting their `app_rpc_result` event, by the browser-minted `callId`. */
  const appCalls = useRef(
    new Map<string, (outcome: { ok: true; result: unknown } | { ok: false; error: string }) => void>()
  )
  /** Dictated clips awaiting their `transcribe_result`, by the browser-minted `callId`, with the connection that carries each. */
  const voiceCalls = useRef(new Map<string, { conn: Conn; settle: (outcome: VoiceOutcome) => void }>())
  /** A connection that closed takes its own waiting clips with it, and no later connection's: the relay has already let go of them. */
  const failVoiceCalls = useCallback((conn: Conn): void => {
    for (const call of [...voiceCalls.current.values()])
      if (call.conn === conn) call.settle({ ok: false, reason: 'failed' })
  }, [])
  const { activeOrg } = useOrgs()

  const stageRuntimeChange = useCallback((id: string, patch: WebchatRuntimeConfig): void => {
    if (!id.startsWith(PG_PREFIX)) return
    const runtime = { ...stagedRuntime.current.get(id), ...patch }
    stagedRuntime.current.set(id, runtime)
    if (!('runtime' in patch || 'model' in patch)) return
    setPgSessions((current) => {
      const session = current[id]
      if (!session || session.realSessionId) return current
      return {
        ...current,
        [id]: {
          ...session,
          runtime: runtime.runtime ?? session.runtime,
          model: runtime.model ?? session.model,
          runtimePending: !runtime.runtime && !runtime.model
        }
      }
    })
  }, [])
  const getPgWorktree = useCallback((id: string): boolean | undefined => stagedWorktree.current.get(id), [])
  const pgSetWorktree = useCallback((id: string, worktree: boolean): void => {
    if (!id.startsWith(PG_PREFIX)) return
    stagedWorktree.current.set(id, worktree)
  }, [])

  const setBusy = useCallback(
    (id: string, v: boolean): void => {
      if (v) busyRef.current[id] = true
      else delete busyRef.current[id]
      // Steerability belongs to the live turn: the next turn's status frame declares it afresh.
      if (!v) delete steerableRef.current[id]
      if (v) stallWatch.observe(id, false)
      else {
        stallWatch.clear(id)
        for (const key of stallResumes.current) if (key.startsWith(laneKey(id))) stallResumes.current.delete(key)
      }
      setPgBusyBy((cur) => (!!cur[id] === v ? cur : { ...cur, [id]: v }))
    },
    [stallWatch]
  )
  const setPgInput = useCallback((id: string, v: string): void => {
    if ((pgDrafts.current[id] ?? '') === v) return
    pgDrafts.current = { ...pgDrafts.current, [id]: v }
    for (const notify of pgDraftListeners.current) notify()
  }, [])
  const subscribePgDraft = useCallback((listener: () => void): (() => void) => {
    pgDraftListeners.current.add(listener)
    return () => pgDraftListeners.current.delete(listener)
  }, [])
  const setPgImage = useCallback((id: string, image?: SessionImage): void => {
    setPgImageBy((cur) => {
      if (image) return { ...cur, [id]: image }
      if (!(id in cur)) return cur
      const next = { ...cur }
      delete next[id]
      return next
    })
  }, [])

  const getPgFiles = useCallback((id: string) => pgFilesBy[id] ?? NO_FILES, [pgFilesBy])
  const setPgFiles = useCallback((id: string, update: (files: ComposerFile[]) => ComposerFile[]): void => {
    setPgFilesBy((cur) => {
      const next = update(cur[id] ?? NO_FILES)
      if (next.length) return { ...cur, [id]: next }
      if (!(id in cur)) return cur
      const rest = { ...cur }
      delete rest[id]
      return rest
    })
  }, [])

  // Close every socket when the provider unmounts (console teardown).
  useEffect(() => {
    const map = conns.current
    const dials = pendingDials.current
    // Strict mode runs this cleanup once on mount in development; without the reset every later dial reads as cancelled.
    closingAll.current = false
    return () => {
      closingAll.current = true
      for (const cancel of dials.values()) cancel()
      dials.clear()
      for (const c of map.values()) {
        c.closing = true
        if (c.reconnectTimer) window.clearTimeout(c.reconnectTimer)
        c.ws?.close()
      }
      map.clear()
    }
  }, [])

  /** Replace a session's steps via an updater. A synthetic 'pg_' session owns a full
   *  Session (keep its tool count in sync); an adopted webchat session keeps only its
   *  live tail in `wcSteps`. */
  const mutateSteps = useCallback((id: string, fn: (steps: SessionStep[]) => SessionStep[]): void => {
    if (id.startsWith(PG_PREFIX)) {
      setPgSessions((cur) => {
        const s = cur[id]
        if (!s) return cur
        const steps = fn(s.steps)
        return {
          ...cur,
          [id]: {
            ...s,
            ...liveActivityStamp(),
            steps,
            toolCount: String(steps.filter((x) => x.kind === 'tool').length)
          }
        }
      })
    } else {
      setWcSteps((cur) => ({ ...cur, [id]: fn(cur[id] ?? NO_STEPS) }))
    }
  }, [])

  const pushStep = useCallback(
    (id: string, step: UnstampedStep): void => mutateSteps(id, (steps) => [...steps, stampStep(step)]),
    [mutateSteps]
  )

  /** Settle any card this lane left standing when its terminal frame lands. The daemon
   *  resolves every pending elicitation as the turn ends, but that output can lose the race
   *  with `done` — which retires the lane cursor, so a later event is dropped and the card
   *  would stay answerable forever. A card cannot outlive its turn, so settle it here. */
  const settleLiveElicits = useCallback(
    (id: string, agentId: string | undefined, turnId: string): void =>
      mutateSteps(id, (steps) => {
        let changed = false
        const next = steps.map((s) => {
          if (s.kind !== 'elicit' || s.turnId !== turnId || (s.agentId ?? undefined) !== agentId) return s
          if (!s.elicit || s.elicit.outcome) return s
          changed = true
          return { ...s, elicit: { ...s.elicit, outcome: 'cancelled' as const } }
        })
        return changed ? next : steps
      }),
    [mutateSteps]
  )

  /** Retire a lane's wait notice on an event that is not folded into a step (a title, a clean end). */
  const retireWaitNotice = useCallback(
    (id: string, agentId: string | undefined, turnId: string): void =>
      mutateSteps(id, (steps) => dropWaitNotices(steps, agentId, turnId)),
    [mutateSteps]
  )

  /** Apply the runtime's streamed session title so a live playground session renames
   *  in place — a synthetic 'pg_' session starts with a static "Chat · <agent>"
   *  label; the agent's auto-generated title arrives mid-turn (like a Slack session's).
   *  Only synthetic sessions are relabeled here; an adopted webchat session already
   *  carries its persisted title from the list fetch. */
  const applyTitle = useCallback((id: string, title: string, agentId?: string): void => {
    if (!title.trim() || !id.startsWith(PG_PREFIX)) return
    setPgSessions((cur) => {
      const s = cur[id]
      if (!s || s.title === title) return cur
      // The conversation title follows the PRIMARY participant's session_info
      // (webchat-multi-agents.md §8); a member's title applies only to its own row.
      if (agentId && s.agentId && agentId !== s.agentId) return cur
      return { ...cur, [id]: { ...s, title } }
    })
  }, [])

  /** Display name of a conversation participant (multi-agent sessions only —
   *  a single-agent session carries no roster and keeps unattributed steps). */
  const participantName = useCallback(
    (id: string, agentId: string | undefined): string | undefined => {
      if (!agentId) return undefined
      const named = rosterNames.current.get(id)?.get(agentId)
      if (named) return named
      const s = pgSessions[id]
      return s?.participants?.find((p) => p.agentId === agentId)?.name
    },
    [pgSessions]
  )

  /** Fold one streamed reply event into the session's steps. Consecutive
   *  thinking / message chunks accumulate into a single PLAN / DONE lane so the
   *  bot turn reads as one block instead of one row per delta. */
  const applyEvent = useCallback(
    (id: string, ev: WebchatEvent, agentId: string | undefined, turnId: string): void => {
      const observedAtMs = Date.now()
      const who = participantName(id, agentId)
      const thread = streamThreads.current.get(`${id}\n${turnId}`)
      const lane = (extra: Omit<SessionStep, 'text' | 'turnId'> & { text: string }): SessionStep =>
        stampStep(
          { ...extra, turnId, ...(agentId ? { agentId } : {}), ...(who ? { who } : {}), ...(thread ? { thread } : {}) },
          observedAtMs
        )
      mutateSteps(id, (arrived) => {
        // Any streamed event ends the wait a `notice` announced, so it retires before this event lands.
        const steps = ev.kind === 'notice' ? arrived : dropWaitNotices(arrived, agentId, turnId)
        // Concurrent participant streams interleave: accumulate each chunk into
        // the most recent step OF THIS LANE (same agentId), not the array tail.
        // A user message is a hard turn boundary — never merge across it, or a
        // participant's SECOND reply would append into its previous turn's
        // block, rendered above the prompt that caused it.
        const laneIndex = (() => {
          for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i]!
            if (step.kind === 'msg' && step.agentId === undefined) {
              // A steer the daemon has not confirmed is no fence: the reply keeps extending the block above it.
              if (step.steer && !step.steered) continue
              return -1
            }
            if ((step.agentId ?? undefined) !== agentId) continue
            // A stable stream turn is also a hard boundary. This covers
            // coalesced/resumed turns that have no newly pushed user row.
            if (step.turnId !== turnId) return -1
            // The supersession marker is a hard boundary: the replacement
            // generation starts fresh blocks instead of merging into it (or
            // into the collapsed discarded work behind it).
            if (step.boundary) return -1
            return i
          }
          return -1
        })()
        const last = laneIndex >= 0 ? steps[laneIndex] : undefined
        const replaceAt = (i: number, step: SessionStep): SessionStep[] => [
          ...steps.slice(0, i),
          step,
          ...steps.slice(i + 1)
        ]
        if (ev.kind === 'superseded') {
          // Turn-final context refresh discarded the streamed candidate
          // (webchat-multi-agents.md §5.4): COLLAPSE the discarded answer —
          // this lane's streamed 'done' blocks since the last user message move
          // into the collapsible work lane ('plan') — then break the lane with
          // a marker so the replacement starts a fresh answer block.
          const collapsed = [...steps]
          for (let i = collapsed.length - 1; i >= 0; i--) {
            const step = collapsed[i]!
            // A steer is part of THIS turn (#1847): the discarded candidate spans it.
            if (step.kind === 'msg' && step.agentId === undefined && !step.steer) break
            if ((step.agentId ?? undefined) !== agentId) continue
            if (step.turnId !== turnId) break
            if (step.boundary) break
            // A shared image is already published and stays where it is.
            if (step.kind === 'done' && !step.sharedImage) collapsed[i] = { ...step, kind: 'plan', demoted: true }
          }
          // The marker lives INSIDE the collapsible work lane ('plan'), at the
          // chronological point the update happened — it is live-only chrome (a
          // refresh rebuilds from the persisted transcript, which never records
          // it), so it must not masquerade as standing conversation content.
          // `boundary` still fences it: replacement chunks start fresh blocks.
          return [
            ...collapsed,
            lane({ kind: 'plan', text: 'The conversation moved on — updating this answer…', boundary: true })
          ]
        }
        if (ev.kind === 'plan') {
          // A snapshot: ACP resends the whole list, so this REPLACES the lane's existing
          // block instead of appending a second one, keeping the position it first took —
          // ahead of the work it planned, exactly as the persisted plan row keeps its `seq`.
          // Fenced by agent and turn like tool_update, but deliberately NOT by `boundary`:
          // the daemon builds ONE TranscriptRecorder per turn, so a context-refresh
          // replacement generation rewrites the SAME row. Stopping at the supersession
          // marker would append a second checklist and leave the live view showing both the
          // discarded plan and the current one, where a reload shows only the latter. The
          // boundary exists to stop streamed TEXT merging across generations; a plan is a
          // snapshot keyed to the turn, so it crosses.
          for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i]!
            // A steer only fences TEXT grouping; the turn's one plan row is still upserted across it.
            if (step.kind === 'msg' && step.agentId === undefined && !step.steer) break
            if ((step.agentId ?? undefined) !== agentId) continue
            if (step.turnId !== turnId) break
            if (step.kind === 'planblock') return replaceAt(i, { ...step, plan: ev.entries, observedAtMs })
          }
          return [...steps, lane({ kind: 'planblock', text: '', plan: ev.entries })]
        }
        if (ev.kind === 'elicitation') {
          // The agent's question, standing in the conversation until it is answered.
          // `boundary` keeps the reply chunks that follow from accumulating into it.
          return [
            ...steps,
            lane({
              kind: 'elicit',
              text: ev.message,
              elicit: {
                requestId: ev.requestId,
                options: ev.options,
                ...(ev.multi ? { multi: ev.multi } : {}),
                ...(ev.text ? { text: ev.text } : {}),
                ...(ev.number ? { number: ev.number } : {}),
                ...(ev.defaultValue !== undefined ? { defaultValue: ev.defaultValue } : {}),
                // A multi-field form: the fields ARE the card, and the descriptors above are
                // absent, so a build that does not know them shows nothing to answer with.
                ...(ev.fields ? { fields: ev.fields } : {}),
                // A URL-mode consent card. Carried through verbatim: the reader has to see the
                // same bytes the agent asked for, so nothing here normalizes or shortens it.
                ...(ev.url ? { url: ev.url } : {})
              },
              boundary: true
            })
          ]
        }
        if (ev.kind === 'elicitation_resolved') {
          // Settle the card in place — the append-only stream's equivalent of Slack
          // rewriting its message. Scanned across the whole transcript, since a card can
          // outlive the lane fences the chunk accumulator stops at, but matched on lane
          // identity too: `elicit-<n>` is unique only within one daemon, so two
          // participants on different daemons can hold the same id concurrently.
          for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i]!
            if (step.kind !== 'elicit' || step.elicit?.requestId !== ev.requestId) continue
            if ((step.agentId ?? undefined) !== agentId || step.turnId !== turnId) continue
            return replaceAt(i, {
              ...step,
              elicit: {
                ...step.elicit,
                outcome: ev.outcome,
                ...(ev.label !== undefined ? { answerLabel: ev.label } : {})
              },
              observedAtMs
            })
          }
          return steps
        }
        if (ev.kind === 'capability_request') {
          // The agent's capability request, standing in the conversation as a card; `boundary` keeps later chunks out of it.
          return [
            ...steps,
            lane({
              kind: 'capability',
              text: ev.summary,
              capability: {
                requestId: ev.requestId,
                generation: ev.generation,
                summary: ev.summary,
                reason: ev.reason,
                link: ev.link
              },
              boundary: true
            })
          ]
        }
        if (ev.kind === 'capability_request_resolved') {
          // Settle the card in place, scanned across the whole transcript: a request may settle days after its turn.
          for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i]!
            if (step.kind !== 'capability' || step.capability?.requestId !== ev.requestId) continue
            if ((step.agentId ?? undefined) !== agentId) continue
            return replaceAt(i, {
              ...step,
              capability: { ...step.capability, resolved: { status: ev.status, text: ev.text } },
              observedAtMs
            })
          }
          return steps
        }
        if (ev.kind === 'fill_request') {
          // A Fill card: the website and its field descriptors, answered over this socket and never kept as a draft; a card handed over again stays one step.
          if (steps.some((step) => step.kind === 'fill' && step.fill?.requestId === ev.card.requestId)) return steps
          return [...steps, lane({ kind: 'fill', text: ev.card.website.origin, fill: ev.card, boundary: true })]
        }
        if (ev.kind === 'fill_resolved') {
          for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i]!
            if (step.kind !== 'fill' || step.fill?.requestId !== ev.requestId) continue
            if ((step.agentId ?? undefined) !== agentId) continue
            return replaceAt(i, { ...step, fill: { ...step.fill, resolved: ev.outcome }, observedAtMs })
          }
          return steps
        }
        if (ev.kind === 'app') {
          // An MCP App's interface, standing in the conversation until it settles. `boundary`
          // keeps the reply chunks that follow from accumulating into it, exactly as an
          // elicitation card's does — the frame is a thing handed to the reader, not text.
          return [
            ...steps,
            lane({
              kind: 'app',
              text: ev.title,
              app: {
                appId: ev.appId,
                title: ev.title,
                toolName: ev.toolName,
                ...(ev.nativeUi ? { nativeUi: ev.nativeUi } : {}),
                ...(ev.html !== undefined ? { html: ev.html } : {}),
                ...(ev.htmlBytes !== undefined ? { htmlBytes: ev.htmlBytes } : {}),
                ...(ev.toolInput ? { toolInput: ev.toolInput } : {}),
                ...(ev.toolResult ? { toolResult: ev.toolResult } : {}),
                ...(ev.csp ? { csp: ev.csp } : {}),
                ...(ev.dimensions ? { dimensions: ev.dimensions } : {})
              },
              boundary: true
            })
          ]
        }
        if (ev.kind === 'app_template') {
          // One ordered slice of a card's template. Appended to the card it names; the renderer
          // arms the frame only once the assembled length reaches the `htmlBytes` the card
          // declared, so a partial document is never handed to an iframe.
          for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i]!
            const body = step.kind === 'app' ? step.app : undefined
            if (!body || body.appId !== ev.appId) continue
            if ((step.agentId ?? undefined) !== agentId) continue
            return replaceAt(i, { ...step, app: { ...body, html: (body.html ?? '') + ev.chunk }, observedAtMs })
          }
          return steps
        }
        if (ev.kind === 'app_resolved') {
          // Settle the frame in place, scanned across the whole transcript and matched on lane
          // identity too — the same rule `elicitation_resolved` follows, and for the same reason:
          // a card outlives the lane fences the chunk accumulator stops at.
          for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i]!
            const body = step.kind === 'app' ? step.app : undefined
            if (!body || body.appId !== ev.appId) continue
            if ((step.agentId ?? undefined) !== agentId) continue
            // The template SURVIVES a bridge settlement, because the page does (§8): `superseded`
            // and `expired` end an arming, and the card still shows what the reader was looking
            // at. Dropping it here would blank the card in place — the persisted row that also
            // holds the template steps aside while this live copy stands, so there would be
            // nothing left to render. A reader-`closed` card hides its page either way, so its
            // document is dropped rather than held.
            const settled = ev.outcome === 'closed' ? (({ html: _html, ...rest }) => rest)(body) : body
            return replaceAt(i, { ...step, app: { ...settled, outcome: ev.outcome }, observedAtMs })
          }
          return steps
        }
        if (ev.kind === 'app_rpc_result') {
          // The answer to something a frame asked. It resolves the waiting promise and leaves no
          // transcript row: the frame renders its own result, and a reader watching a page work
          // does not need a log line per click.
          appCalls.current.get(ev.callId)?.(ev.outcome)
          return steps
        }
        if (ev.kind === 'notice') {
          // One current wait per turn; standing notices survive updates, and empty text clears only the wait.
          const next = ev.standing ? steps : dropWaitNotices(steps, agentId, turnId)
          if (!ev.text) return next
          return [
            ...next,
            lane({ kind: 'notice', text: ev.text, ...(ev.standing ? { standing: true } : {}), boundary: true })
          ]
        }
        if (ev.kind === 'message') {
          if (last && last.kind === 'done' && last.who === who && last.segmentId === ev.segmentId) {
            return replaceAt(laneIndex, { ...last, text: last.text + ev.text, observedAtMs })
          }
          return [
            ...steps,
            lane({
              kind: 'done',
              text: ev.text,
              ...(ev.segmentId ? { segmentId: ev.segmentId } : {}),
              ...(ev.postId ? { postId: ev.postId } : {})
            })
          ]
        }
        if (ev.kind === 'image') {
          // Its own bubble keyed by the post, so text before and after it never merges across the card.
          const toolSessionId =
            agentSessionIds.current.get(id)?.get(agentId ?? '') ?? agentSessionIds.current.get(id)?.get('')
          return upsertImageStep(
            steps,
            lane({
              kind: 'done',
              text: ev.text,
              segmentId: ev.postId,
              postId: ev.postId,
              sharedImage: {
                attachment: ev.attachment,
                original: ev.original,
                revision: ev.revision,
                ...(ev.download ? { download: ev.download } : {})
              },
              ...(toolSessionId ? { toolSessionId } : {})
            })
          )
        }
        if (ev.kind === 'thinking') {
          if (last && last.kind === 'plan' && last.who === who) {
            return replaceAt(laneIndex, { ...last, text: last.text + ev.text, observedAtMs })
          }
          return [...steps, lane({ kind: 'plan', text: ev.text })]
        }
        if (ev.kind === 'tool_call') {
          // The owning participant's daemon session (recorded from its status
          // lane) — the tool-body read must target the session that logged this
          // call, not the conversation's primary. Falls back through the sole/
          // primary lane key; absent until that lane's first status frame lands,
          // in which case the detail view falls back to the row's realSessionId.
          const toolSessionId =
            agentSessionIds.current.get(id)?.get(agentId ?? '') ?? agentSessionIds.current.get(id)?.get('')
          return [
            ...steps,
            lane({
              kind: 'tool',
              text: ev.title || 'tool call',
              toolCallId: ev.toolCallId,
              toolStatus: ev.status,
              ...(toolSessionId ? { toolSessionId } : {})
            })
          ]
        }
        if (ev.kind === 'tool_update') {
          // Address the update to ITS call, not the lane tail: ACP allows parallel
          // tool calls, so the most recent tool step may belong to a different call.
          // Same fences as the lane scan above — never cross a user message, a
          // foreign turn, or the supersession boundary. A steer (#1847) is not a fence here: a
          // call that started before it still completes in this turn and must find its row.
          for (let i = steps.length - 1; i >= 0; i--) {
            const step = steps[i]!
            if (step.kind === 'msg' && step.agentId === undefined && !step.steer) break
            if ((step.agentId ?? undefined) !== agentId) continue
            if (step.turnId !== turnId) break
            if (step.boundary) break
            if (step.kind === 'tool' && step.toolCallId === ev.toolCallId) {
              return replaceAt(i, {
                ...step,
                toolStatus: ev.status,
                ...(ev.title ? { text: ev.title } : {}),
                observedAtMs
              })
            }
          }
          return steps // no matching call in this lane (e.g. suppressed tool_call)
        }
        return steps
      })
    },
    [mutateSteps, participantName]
  )

  // WebSocket messages arrive as separate browser tasks, so React cannot batch
  // their state updates automatically. Accumulate text per participant lane for
  // one animation frame (with a 50 ms background-tab cap) and commit once.
  const applyEventRef = useRef(applyEvent)
  applyEventRef.current = applyEvent
  const deltaBufferRef = useRef<WebchatDeltaBuffer | null>(null)
  if (!deltaBufferRef.current) {
    deltaBufferRef.current = createWebchatDeltaBuffer((batch) => {
      applyEventRef.current(batch.sessionId, batch.event, laneAgentId(batch.laneKey), batch.turnId)
    })
  }
  const deltaBuffer = deltaBufferRef.current
  useEffect(() => () => deltaBuffer.discardAll(), [deltaBuffer])
  useEffect(() => () => stallWatch.clearAll(), [stallWatch])

  /** Fold a status snapshot (model / context / tokens / cost) into the session's headline
   *  fields + `usage` — this is the live status bar, NOT a transcript step. Only defined
   *  fields overwrite, so a partial snapshot (context-only mid-turn) never clears the
   *  model or the last token total. Playground sessions only (adopted webchat rows carry
   *  their own persisted headline). */
  const applyStatus = useCallback((id: string, st: WebchatStatus, agentId?: string): void => {
    // Steerability is read even for an adopted session with no pgSessions row: pgSend's
    // queue-or-steer decision needs it, and only the daemon knows the live runtime.
    if (st.steerable !== undefined) {
      if (st.steerable) steerableRef.current[id] = true
      else delete steerableRef.current[id]
    }
    // Record every participant's session id BEFORE the primary fence below —
    // member lanes never reach the session-row merge, but their tool steps need
    // the owning session for the live tool-body read (keyed '' for the sole/
    // primary lane, whose frames may omit agentId).
    if (st.sessionId) {
      const perAgent = agentSessionIds.current.get(id) ?? new Map<string, string>()
      perAgent.set(agentId ?? '', st.sessionId)
      agentSessionIds.current.set(id, perAgent)
      void applyPendingShare(id, st.sessionId)
    }
    setPgSessions((cur) => {
      const s = cur[id]
      if (!s) return cur
      // Headline runtime/usage fields track the PRIMARY participant; a member
      // agent's status frames only belong to its own session row (multi-agent
      // conversations expose no in-conversation runtime controls anyway).
      if (agentId && s.agentId && agentId !== s.agentId) return cur
      const usage = {
        ...s.usage,
        ...(st.contextUsed !== undefined ? { contextUsed: st.contextUsed } : {}),
        ...(st.contextSize !== undefined ? { contextSize: st.contextSize } : {}),
        ...(st.totalTokens !== undefined ? { totalTokens: st.totalTokens } : {}),
        ...(st.costAmount !== undefined ? { costAmount: st.costAmount } : {}),
        ...(st.costCurrency !== undefined ? { costCurrency: st.costCurrency } : {})
      }
      return {
        ...cur,
        [id]: {
          ...s,
          usage,
          ...(st.runtime !== undefined ? { runtime: st.runtime } : {}),
          ...(st.model !== undefined ? { model: st.model } : {}),
          ...(st.runtime !== undefined && st.model !== undefined ? { runtimePending: false } : {}),
          ...(st.models !== undefined ? { availableModels: st.models } : {}),
          ...(st.effort !== undefined ? { effort: st.effort } : {}),
          ...(st.efforts !== undefined ? { availableEfforts: st.efforts } : {}),
          ...(st.permissionMode !== undefined ? { permissionMode: st.permissionMode } : {}),
          ...(st.permissionModes !== undefined ? { availablePermissionModes: st.permissionModes } : {}),
          ...(st.fastMode !== undefined ? { fastMode: st.fastMode } : {}),
          ...(st.fastModeAvailable !== undefined ? { fastModeAvailable: st.fastModeAvailable } : {}),
          ...(st.steerable !== undefined ? { steerable: st.steerable } : {}),
          ...(st.sessionId !== undefined ? { realSessionId: st.sessionId } : {}),
          ...(st.totalTokens !== undefined ? { tokens: fmtCountCompact(st.totalTokens) } : {}),
          ...(st.costAmount !== undefined ? { cost: fmtCost(st.costAmount, st.costCurrency) } : {})
        }
      }
    })
  }, [])

  // ── stream lanes ──────────────────────────────────────────────────────────
  // Cursor keys come from lib/webchat-lanes.ts. Agent-tagged frames match their
  // exact lane only — an unknown tagged participant is admitted lazily from its
  // ack — while the sole-lane fallback is reserved for legacy frames that omit
  // agentId.
  const lanesOf = (id: string): string[] => lanesOfLanes(streamCursors.current, id)
  const finishedFor = (id: string, turnId: string | undefined): ReadonlySet<string> | undefined => {
    const rec = finishedTurnLanes.current.get(id)
    return rec && rec.turnId === turnId ? rec.agents : undefined
  }
  const cursorKeyFor = (id: string, agentId?: string): string | undefined =>
    cursorKeyForLanes(streamCursors.current, id, agentId)
  /** Re-arm a busy session's stall watch from its lanes: a hole resumes soon, silence only after a long quiet. */
  const watchLanes = (id: string): void => {
    if (!busyRef.current[id]) return stallWatch.clear(id)
    const gap = lanesOf(id).some((key) => {
      const cursor = streamCursors.current.get(key)
      return cursor !== undefined && webchatCursorHasGap(cursor)
    })
    stallWatch.observe(id, gap)
  }
  // A steer the daemon could not steer runs as its own turn later: its frames admit a lane
  // exactly like the in-flight send's would, so the reply is not dropped.
  const pendingTurnIdFor = (id: string, turnId: string | undefined): string | undefined =>
    turnId !== undefined && steerTurns.current.get(id)?.has(turnId) ? turnId : pendingTurnIds.current.get(id)
  // REACTIVE lane membership (review fix): the cursor map is a ref, and a
  // lane's removal (a peer's non-final done) may arrive with no other state
  // change — reading the ref at render time would keep showing a finished
  // agent as typing until someone else emits. Every cursor add/delete calls
  // syncBusyLanes, which mirrors the membership into state only when it
  // actually changed.
  const [busyLaneAgents, setBusyLaneAgents] = useState<Record<string, string[]>>({})
  const syncBusyLanes = useCallback((id: string) => {
    setBusyLaneAgents((current) => {
      const next = lanesOfLanes(streamCursors.current, id)
        .map((key) => laneAgentId(key))
        .filter((agentId): agentId is string => agentId !== undefined)
        .sort()
      const previous = current[id] ?? []
      if (previous.length === next.length && previous.every((value, i) => value === next[i])) return current
      return { ...current, [id]: next }
    })
  }, [])
  const getBusyLaneAgentIds = useCallback((id: string): string[] => busyLaneAgents[id] ?? [], [busyLaneAgents])
  const dropLanes = (id: string): void => {
    // Preserve text already received before surfacing a terminal connection
    // error; otherwise the final sub-frame would disappear from the transcript.
    deltaBuffer.flushSession(id)
    for (const key of lanesOf(id)) {
      streamCursors.current.delete(key)
      coldAttached.current.delete(key)
    }
    syncBusyLanes(id)
  }

  /** Put a steer the daemon refused (or a lost socket dropped) back into the composer's queue
   *  at its send position: the user still sees it, can cancel it, and it goes out in order once
   *  the turn ends. Two refusals arriving A then B therefore restore [A, B], never [B, A]. */
  const requeueSteer = useCallback(
    (id: string, turnId: string, steer: PendingSteer): void => {
      steerTurns.current.get(id)?.delete(turnId)
      mutateSteps(id, (steps) => steps.filter((s) => s.turnId !== turnId))
      const queued: QueuedTurn = {
        queueId: randomUuid(),
        text: steer.text,
        agentId: steer.agentId,
        seq: steer.seq,
        ...(steer.conversationId ? { conversationId: steer.conversationId } : {})
      }
      const insert = (queue: QueuedTurn[]): QueuedTurn[] => {
        const at = queue.findIndex((q) => (q.seq ?? Number.POSITIVE_INFINITY) > steer.seq)
        return at < 0 ? [...queue, queued] : [...queue.slice(0, at), queued, ...queue.slice(at)]
      }
      pgQueueRef.current[id] = insert(pgQueueRef.current[id] ?? NO_QUEUE)
      setPgQueueBy((cur) => ({ ...cur, [id]: insert(cur[id] ?? NO_QUEUE) }))
    },
    [mutateSteps]
  )

  /** Steers of a session still awaiting the daemon's verdict — they keep their turnId until it comes. */
  const hasUnackedSteers = (id: string): boolean => (steerTurns.current.get(id)?.size ?? 0) > 0

  /** The daemon took this steer into the running turn: the step now fences the reply that follows it. */
  const markSteered = useCallback(
    (id: string, turnId: string): void => {
      mutateSteps(id, (steps) =>
        steps.map((s) => (s.turnId === turnId && s.steer && !s.steered ? { ...s, steered: true } : s))
      )
    },
    [mutateSteps]
  )

  const failStream = useCallback(
    (id: string, message: string): void => {
      dropLanes(id)
      reconnectAttempts.current.delete(id)
      // An unacked steer may already have reached the runtime, so it is NOT turned into a fresh
      // turn here — that could run the instruction twice. It keeps its turnId and is re-sent on
      // the next socket, where the daemon reconciles it; until then the delivery reads as uncertain.
      if (hasUnackedSteers(id)) {
        pushStep(id, {
          kind: 'done',
          text: '⚠️ Could not confirm that your last message reached the agent — it is re-sent once the connection returns.'
        })
      }
      pushStep(id, { kind: 'done', text: `⚠️ ${message}` })
      setBusy(id, false)
    },
    [pushStep, setBusy]
  )

  /** Retire a cold-attached turn's replayed steps by stamping the reply's canonical
   *  postId on them (see `coldAttached`), once both the postId and the lane's `done`
   *  are in — either order: the failure path sends `done` before the reply post. */
  const anchorColdTurn = useCallback(
    (id: string, cursorKey: string): void => {
      const cold = coldAttached.current.get(cursorKey)
      const postId = cold?.postId
      if (!cold || !postId || !cold.done) return
      coldAttached.current.delete(cursorKey)
      const agentId = laneAgentId(cursorKey)
      mutateSteps(id, (steps) =>
        steps.map((step) =>
          step.turnId === cold.turnId && (step.agentId ?? undefined) === agentId && !step.postId
            ? { ...step, postId }
            : step
        )
      )
    },
    [mutateSteps]
  )

  /** Ask the daemon to replay one lane from where its cursor stands (also used inside connect()). */
  const sendLaneResumeOn = (ws: WebSocket, key: string): void => {
    const cursor = streamCursors.current.get(key)
    const turnId = cursor?.turnId ?? cursor?.requestedTurnId
    if (!cursor || !turnId || ws.readyState !== WebSocket.OPEN) return
    cursor.resumeGeneration += 1
    const agentId = laneAgentId(key)
    ws.send(
      JSON.stringify({
        type: 'resume',
        turnId,
        ...(agentId ? { agentId } : {}),
        generation: cursor.resumeGeneration,
        afterIndex: cursor.nextIndex - 1
      })
    )
  }

  /** Replay one acked lane the socket may have lost frames of; its verdict is read leniently (see `stallResumes`). */
  const resumeStalledLane = (ws: WebSocket, key: string): void => {
    if (!streamCursors.current.get(key)?.turnId) return
    stallResumes.current.add(key)
    sendLaneResumeOn(ws, key)
  }
  stallResumeRef.current = (id: string): void => {
    if (!busyRef.current[id]) return
    const ws = conns.current.get(id)?.ws
    if (ws?.readyState === WebSocket.OPEN) for (const key of lanesOf(id)) resumeStalledLane(ws, key)
    // A resume that replays nothing is the healthy quiet case — keep watching.
    stallWatch.observe(id, false)
  }

  /** Open the lane of a steer the daemon admitted as its own turn (#547): the step becomes an
   *  ordinary user turn, the lane binds to that turnId and — for a copy re-sent after a reconnect,
   *  or one deferred behind an older lane — a resume pulls the reply already streamed elsewhere. */
  const openSteerTurnLane = useCallback(
    (id: string, turnId: string, steer: PendingSteer, agentId: string | undefined, resume: boolean): void => {
      steerTurns.current.get(id)?.delete(turnId)
      mutateSteps(id, (steps) => steps.map((s) => (s.turnId === turnId && s.steer ? { ...s, steer: undefined } : s)))
      pendingTurnIds.current.set(id, turnId)
      finishedTurnLanes.current.delete(id)
      const cursor = createWebchatCursor<WebchatOutput, WebchatDone>(turnId)
      bindWebchatTurn(cursor, turnId)
      const key = laneKey(id, agentId ?? steer.agentId)
      streamCursors.current.set(key, cursor)
      syncBusyLanes(id)
      setBusy(id, true)
      const ws = conns.current.get(id)?.ws
      if (resume && ws) sendLaneResumeOn(ws, key)
    },
    [mutateSteps, setBusy, syncBusyLanes]
  )

  /** When the last lane retires, a steer accepted as its own turn meanwhile takes over (true), so
   *  the ack that arrived ahead of the older turn's replayed `done` is not lost with it. */
  const openAcceptedSteerLane = useCallback(
    (id: string): boolean => {
      const entry = [...(steerTurns.current.get(id)?.entries() ?? [])].find(([, s]) => s.acceptedAsTurn)
      if (!entry) return false
      const [turnId, steer] = entry
      openSteerTurnLane(id, turnId, steer, steer.acceptedAgentId, true)
      return true
    },
    [openSteerTurnLane]
  )

  const applyStreamResult = useCallback(
    (id: string, cursorKey: string, result: OrderedWebchatResult<WebchatOutput, WebchatDone>): void => {
      const agentId = laneAgentId(cursorKey)
      if (result.overflow) {
        failStream(id, 'Connection interrupted — refresh to load the complete response.')
        return
      }
      for (const output of result.outputs) {
        if (output.status) applyStatus(id, output.status, agentId)
        const event = output.event
        if (event) {
          if (event.kind !== 'session_info' && event.kind !== 'notice')
            answeredTurns.current.add(`${id}\n${output.turnId}`)
          if (event.kind === 'message' || event.kind === 'thinking') {
            deltaBuffer.enqueue(cursorKey, id, output.turnId, event)
          } else {
            // Tool/supersession events are ordering fences: make preceding text
            // visible before applying the non-text event.
            deltaBuffer.flush(cursorKey)
            if (event.kind === 'session_info') {
              // Not a step, but still streamed by a live runtime — so it ends the wait too.
              applyTitle(id, event.title, agentId)
              retireWaitNotice(id, agentId, output.turnId)
            } else applyEvent(id, event, agentId, output.turnId)
          }
        }
      }
      if (!result.done) return
      // `done` is a hard fence and must not clear busy state before the last
      // buffered reply text has committed.
      deltaBuffer.flush(cursorKey)
      // Every replayed step of a cold-attached turn is now committed — anchor it. Only
      // after the flush: the final chunk becomes a step here.
      const cold = coldAttached.current.get(cursorKey)
      if (cold) {
        cold.done = true
        anchorColdTurn(id, cursorKey)
      }
      reconnectAttempts.current.delete(id)
      streamCursors.current.delete(cursorKey)
      syncBusyLanes(id)
      const finishedTurnId = result.done.turnId
      // A read started after this moment holds everything the lane saved (webchat-transcript-refresh.md §3).
      const laneDoneAtMs = Date.now()
      mutateSteps(id, (steps) =>
        steps.some((step) => step.turnId === finishedTurnId && step.kind !== 'msg' && step.laneDoneAtMs === undefined)
          ? steps.map((step) =>
              step.turnId === finishedTurnId &&
              step.kind !== 'msg' &&
              (step.agentId ?? undefined) === agentId &&
              step.laneDoneAtMs === undefined
                ? { ...step, laneDoneAtMs }
                : step
            )
          : steps
      )
      if (
        !lanesOf(id).some((key) => {
          const cursor = streamCursors.current.get(key)
          return (cursor?.turnId ?? cursor?.requestedTurnId) === finishedTurnId
        })
      )
        mutateSteps(id, (steps) =>
          steps.map((step) =>
            step.kind === 'msg' && step.turnId === finishedTurnId ? { ...step, turnComplete: true } : step
          )
        )
      if (agentId && result.done.turnId) {
        const rec = finishedTurnLanes.current.get(id)
        if (rec && rec.turnId === result.done.turnId) rec.agents.add(agentId)
        else finishedTurnLanes.current.set(id, { turnId: result.done.turnId, agents: new Set([agentId]) })
      }
      if (result.done.turnId) settleLiveElicits(id, agentId, result.done.turnId)
      if (result.done.error) {
        // The notice STAYS on a failure: a turn that died waiting for its pod is explained by it.
        const name = participantName(id, agentId)
        const thread = streamThreads.current.get(`${id}\n${result.done.turnId}`)
        // A person's cancel is no failure: the daemon records it in the transcript ("🛑 Turn cancelled.").
        if (result.done.error !== 'cancel') {
          pushStep(id, {
            kind: 'done',
            turnId: result.done.turnId,
            ...(agentId ? { agentId } : {}),
            ...(name ? { who: name } : {}),
            ...(thread ? { thread } : {}),
            text: `⚠️ ${result.done.error}`
          })
          // A turn that failed before any output was never processed: its text returns to the composer for a resend.
          const key = `${id}\n${result.done.turnId}`
          const sent = composerTurns.current.get(key)
          if (sent !== undefined && !answeredTurns.current.has(key)) {
            const current = pgDrafts.current[id] ?? ''
            setPgInput(id, current.trim() ? `${sent}\n\n${current}` : sent)
          }
        }
      } else {
        // A lane can end having streamed nothing at all — a silent AC_NO_RESPONSE decline holds
        // every chunk back — so a clean end is the last chance to retire the wait it announced.
        retireWaitNotice(id, agentId, result.done.turnId)
      }
      composerTurns.current.delete(`${id}\n${result.done.turnId}`)
      answeredTurns.current.delete(`${id}\n${result.done.turnId}`)
      // The turn stays busy until every targeted participant's lane finished — unless a steer the
      // daemon already admitted as its own turn was waiting for exactly this lane to retire.
      if (lanesOf(id).length === 0 && !openAcceptedSteerLane(id)) setBusy(id, false)
    },
    [
      anchorColdTurn,
      applyEvent,
      openAcceptedSteerLane,
      applyStatus,
      applyTitle,
      deltaBuffer,
      failStream,
      mutateSteps,
      participantName,
      pushStep,
      retireWaitNotice,
      setBusy,
      setPgInput,
      settleLiveElicits
    ]
  )

  // The Fill cards this browser asked a daemon to open: another tab's turn streams its own cards to this socket too.
  const openedFills = useRef<Set<string>>(new Set())
  const receiveOutput = useCallback(
    (id: string, output: WebchatOutput): void => {
      // A dictated clip's answer rides a turn id no cursor holds: it settles the call this browser made and reaches no lane (webchat-voice-input.md §6.3).
      if (output.event?.kind === 'transcribe_result') {
        voiceCalls.current.get(output.event.callId)?.settle(voiceOutcome(output.event.outcome))
        return
      }
      if (output.thread) streamThreads.current.set(`${id}\n${output.turnId}`, output.thread)
      let key = cursorKeyFor(id, output.agentId)
      // A warm session's first stream frame can beat the participant's ack to
      // the browser (the daemon emits it synchronously inside turn admission).
      // Any tagged frame of the in-flight turn admits the lane exactly like the
      // ack — dropping it would leave the ordered cursor holding every later
      // frame while it waits for this one (webchat-multi-agents.md §5.3).
      if (
        !key &&
        admitsLane(output.agentId, output.turnId, pendingTurnIdFor(id, output.turnId), finishedFor(id, output.turnId))
      ) {
        key = laneKey(id, output.agentId)
        streamCursors.current.set(key, createWebchatCursor<WebchatOutput, WebchatDone>(output.turnId))
        syncBusyLanes(id)
      }
      const cursor = key ? streamCursors.current.get(key) : undefined
      if (!key || !cursor || !bindWebchatTurn(cursor, output.turnId)) {
        // A card event no lane's cursor takes: its turn ended, or it answers an op outside any turn; one a live cursor takes stays ordered, or its skipped index would wedge the lane.
        const orphan = output.event
        // Each is correct unordered and repeated: an RPC result by its `callId`, a settlement by its `appId`, a Fill card this browser opened by its `requestId`.
        if (
          orphan &&
          (orphan.kind === 'app_rpc_result' ||
            orphan.kind === 'app_resolved' ||
            (orphan.kind === 'fill_request' && openedFills.current.has(orphan.card.requestId)))
        ) {
          applyEventRef.current(id, orphan, output.agentId, output.turnId)
        }
        return
      }
      reconnectAttempts.current.delete(id)
      applyStreamResult(id, key, acceptWebchatOutput(cursor, output))
      watchLanes(id)
    },
    [applyStreamResult]
  )

  const receiveDone = useCallback(
    (id: string, done: WebchatDone): void => {
      // A steered message's own stream ends at once: the running turn's lane carries the reply,
      // so this terminal frame settles the steer and must not touch busy state or lanes.
      const steered = steerTurns.current.get(id)?.has(done.turnId) === true
      if (steered && (done.stopReason === 'steered_into_turn' || done.stopReason === 'coalesced_into_turn')) {
        steerTurns.current.get(id)?.delete(done.turnId)
        markSteered(id, done.turnId)
        return
      }
      if (steered) steerTurns.current.get(id)?.delete(done.turnId)
      if (done.thread) streamThreads.current.set(`${id}\n${done.turnId}`, done.thread)
      let key = cursorKeyFor(id, done.agentId)
      // Same early-frame admission as receiveOutput: a participant's terminal
      // frame (e.g. a coalesced turn's immediate done) may also beat its ack.
      if (
        !key &&
        admitsLane(done.agentId, done.turnId, pendingTurnIdFor(id, done.turnId), finishedFor(id, done.turnId))
      ) {
        key = laneKey(id, done.agentId)
        streamCursors.current.set(key, createWebchatCursor<WebchatOutput, WebchatDone>(done.turnId))
        syncBusyLanes(id)
      }
      const cursor = key ? streamCursors.current.get(key) : undefined
      if (!key || !cursor) return
      applyStreamResult(id, key, acceptWebchatDone(cursor, done))
      watchLanes(id)
    },
    [applyStreamResult]
  )

  const lastProbeAt = useRef<Map<string, number>>(new Map())
  const probeTimers = useRef<Map<string, number>>(new Map())
  // What each socket's probe asks for: a thread's stream, the root's (`null`), or, absent, the newest.
  const probeScopes = useRef<Map<string, string | null>>(new Map())
  const attachFrame = (id: string, agentId: string): string => {
    const scope = probeScopes.current.get(id)
    return JSON.stringify({ type: 'attach', agentId, ...(scope !== undefined ? { thread: scope } : {}) })
  }
  /** Ask each verified participant's daemon whether a turn this socket has no lane for is streaming; a hit reattaches it. */
  const probeAttach = useCallback((id: string): void => {
    const conn = conns.current.get(id)
    const ws = conn?.ws
    if (!conn?.probeIds || ws?.readyState !== WebSocket.OPEN) return
    if (busyRef.current[id] || lanesOfLanes(streamCursors.current, id).length > 0) return
    lastProbeAt.current.set(id, Date.now())
    for (const probeId of conn.probeIds) ws.send(attachFrame(id, probeId))
  }, [])

  // Agents whose live turn the daemon can no longer replay from its start (`stream_gap`): no lane, but Stop still applies.
  const unstreamedRef = useRef<Map<string, Set<string>>>(new Map())
  const unstreamedTimers = useRef<Map<string, number>>(new Map())
  const [unstreamedBy, setUnstreamedBy] = useState<Record<string, boolean>>({})
  // The runtime's predicted next prompt per session and thread (a coordinator's task predicts in its own); sending anything retires it.
  const [suggestionBy, setSuggestionBy] = useState<Record<string, string>>({})
  const setSuggestion = useCallback((id: string, text?: string, thread?: string): void => {
    const key = suggestionKey(id, thread)
    setSuggestionBy((cur) => {
      if (cur[key] === text) return cur
      const next = { ...cur }
      if (text) next[key] = text
      else delete next[key]
      return next
    })
  }, [])
  const markUnstreamed = useCallback((id: string, agentId: string | undefined, live: boolean): void => {
    const agents = unstreamedRef.current.get(id) ?? new Set<string>()
    if (agentId === undefined) agents.clear()
    else if (live) agents.add(agentId)
    else agents.delete(agentId)
    const on = agents.size > 0
    if (on) unstreamedRef.current.set(id, agents)
    else unstreamedRef.current.delete(id)
    setUnstreamedBy((cur) => (!!cur[id] === on ? cur : { ...cur, [id]: on }))
    const timer = unstreamedTimers.current.get(id)
    if (!on) {
      if (timer !== undefined) window.clearTimeout(timer)
      unstreamedTimers.current.delete(id)
      return
    }
    // Activity can stop before the daemon marks the stream complete, so keep asking until a verdict clears it.
    if (timer !== undefined) return
    unstreamedTimers.current.set(
      id,
      window.setTimeout(() => {
        unstreamedTimers.current.delete(id)
        // Ask only these agents, even beside another participant's live lane: every verdict re-arms or clears, and a close clears.
        const ws = conns.current.get(id)?.ws
        if (ws?.readyState !== WebSocket.OPEN) return
        for (const probeId of unstreamedRef.current.get(id) ?? []) ws.send(attachFrame(id, probeId))
      }, UNSTREAMED_REPROBE_MS)
    )
  }, [])

  /** Open (or reuse) the webchat socket for a session. `conversationId` RESUMES an
   *  existing conversation (adopted webchat sessions); omit it for a fresh playground
   *  turn (the CP mints the id). */
  const connect = useCallback(
    (id: string, agentId: string, conversationId?: string, resumeStream = false, probeOnReady = false): Conn => {
      const resumeId = conversationId ?? conversationIds.current.get(id)
      if (resumeId) conversationIds.current.set(id, resumeId)
      const existing = conns.current.get(id)
      if (existing) {
        // Reuse a still-pending (ws not yet assigned) or live/connecting socket. A
        // CLOSED/CLOSING one is stale — drop it so we rebuild below, otherwise a
        // dropped socket would be reused forever and a resume's conversationId lost.
        const rs = existing.ws?.readyState
        const sameConversation = !resumeId || !existing.conversationId || existing.conversationId === resumeId
        if (sameConversation && (rs === undefined || rs === WebSocket.CONNECTING || rs === WebSocket.OPEN)) {
          return existing
        }
        existing.closing = true
        if (existing.reconnectTimer) window.clearTimeout(existing.reconnectTimer)
        existing.ws?.close()
        conns.current.delete(id)
      }

      // Remove THIS conn from the map if it's still the mapped one — lets the next
      // connect() rebuild instead of handing back a dead/rejected connection.
      const dropSelf = (): void => {
        if (conns.current.get(id) === conn) conns.current.delete(id)
      }

      const sendLaneResume = (ws: WebSocket, key: string): void => sendLaneResumeOn(ws, key)

      /** The turn nobody acked yet, if this reconnect should put it back on the wire (once per socket). */
      const unackedTurn = (
        ws: WebSocket
      ): NonNullable<ReturnType<typeof pendingTurnFrames.current.get>> | undefined => {
        const pending = pendingTurnFrames.current.get(id)
        if (!pending || pending.resentOn === ws || ws.readyState !== WebSocket.OPEN) return undefined
        const lanes = lanesOf(id).map((key) => streamCursors.current.get(key))
        const unacked =
          lanes.length > 0 &&
          lanes.every((cursor) => cursor && cursor.turnId === undefined && cursor.requestedTurnId === pending.turnId)
        return unacked ? pending : undefined
      }

      const sendResume = (ws: WebSocket): void => {
        // Nobody acked the in-flight turn: it may not exist anywhere, so re-send it (same turnId) rather than resume a stream never opened — the daemon answers an admitted copy `busy`, and that ack attaches us (see the ack handler).
        const pending = unackedTurn(ws)
        if (pending) {
          pending.resentOn = ws
          ws.send(pending.frame)
          return
        }
        // One resume per live lane — a multi-agent turn streams from several
        // participants, each with its own daemon-side replay window.
        for (const key of lanesOf(id)) sendLaneResume(ws, key)
      }

      /** Steers nobody acked ride every new socket (same turnId): the daemon joins a copy to an
       *  admission still pending, confirms one it already steered, reports one that became its own
       *  turn as accepted, and only a steer it never saw is steered or refused afresh. */
      const resendUnackedSteers = (ws: WebSocket): void => {
        if (ws.readyState !== WebSocket.OPEN) return
        for (const steer of steerTurns.current.get(id)?.values() ?? []) {
          if (steer.sentOn === ws) continue
          if (steer.sentOn) steer.resent = true
          steer.sentOn = ws
          ws.send(steer.frame)
        }
      }

      /** A reconnect can beat the original turn across different relay links.
       * Retry only inside the same bounded admission window; once the delayed
       * turn exists, daemon replay recovers everything emitted in the meantime. */
      const scheduleResumeRetry = (ws: WebSocket): void => {
        const attempt = reconnectAttempts.current.get(id) ?? 0
        if (attempt >= WEBCHAT_RECONNECT_MAX_ATTEMPTS) {
          failStream(id, 'The response could not be resumed — refresh to load its latest state.')
          return
        }
        reconnectAttempts.current.set(id, attempt + 1)
        const delay = Math.min(WEBCHAT_RECONNECT_MAX_MS, WEBCHAT_RECONNECT_BASE_MS * 2 ** attempt)
        conn.reconnectTimer = window.setTimeout(() => {
          conn.reconnectTimer = undefined
          if (!busyRef.current[id] || conns.current.get(id) !== conn) return
          sendResume(ws)
        }, delay)
      }

      const scheduleReconnect = (): void => {
        // The pre-send retry in pgSend owns a dial that has not put its turn on the wire yet.
        if (pendingDials.current.has(id)) return
        const reconnectId = conn.conversationId ?? resumeId ?? conversationIds.current.get(id)
        // An unacked steer keeps reconnecting too: its verdict is the only way to learn whether the
        // runtime took it, and its identity must survive until then.
        if (closingAll.current || conn.closing || (!busyRef.current[id] && !hasUnackedSteers(id)) || !reconnectId) {
          setBusy(id, false)
          return
        }
        const attempt = reconnectAttempts.current.get(id) ?? 0
        if (attempt >= WEBCHAT_RECONNECT_MAX_ATTEMPTS) {
          failStream(id, 'Connection interrupted.')
          return
        }
        reconnectAttempts.current.set(id, attempt + 1)
        const delay = Math.min(WEBCHAT_RECONNECT_MAX_MS, WEBCHAT_RECONNECT_BASE_MS * 2 ** attempt)
        conn.reconnectTimer = window.setTimeout(() => {
          conn.reconnectTimer = undefined
          if ((!busyRef.current[id] && !hasUnackedSteers(id)) || conns.current.has(id)) return
          void connect(id, agentId, reconnectId, true).ready.catch(() => {})
        }, delay)
      }

      const ready = new Promise<WebSocket>((resolve, reject) => {
        const orgId = activeOrg?.id
        if (!orgId) return reject(new Error('no active org'))
        // A continuation re-mints through the session-target route on every (re)connect, so the CP re-runs its gates.
        const targetSessionId = sessionTargets.current.get(id)
        void (
          targetSessionId !== undefined
            ? webchatSessionWsUrl(orgId, targetSessionId)
            : webchatWsUrl(orgId, agentId, resumeId, rosterAgentIds.current.get(id))
        )
          .then((url) => {
            if (closingAll.current || conn.closing) throw new Error('connection cancelled')
            const ws = new WebSocket(url)
            ws.onerror = () => reject(new Error('webchat connection failed'))
            ws.onclose = () => {
              reject(new Error('webchat connection closed before ready'))
              failVoiceCalls(conn)
              if (conn.reconnectTimer) window.clearTimeout(conn.reconnectTimer)
              conn.reconnectTimer = undefined
              // What the relay offered went with this socket; a later connection's offer is not this one's to take back.
              if (conns.current.get(id) === conn)
                setRelayFeaturesBy((cur) =>
                  id in cur ? Object.fromEntries(Object.entries(cur).filter(([key]) => key !== id)) : cur
                )
              dropSelf()
              markUnstreamed(id, undefined, false)
              if (busyRef.current[id] || hasUnackedSteers(id)) scheduleReconnect()
              else setBusy(id, false)
            }
            /** A per-participant rejection: fail only that lane — the other targets of a multi-agent turn keep streaming. */
            const rejectLane = (
              agentId: string | undefined,
              turnId: string | undefined,
              reason: string | undefined,
              detail?: string
            ) => {
              const key = cursorKeyFor(id, agentId)
              if (key) {
                deltaBuffer.flush(key)
                streamCursors.current.delete(key)
                syncBusyLanes(id)
              }
              const name = participantName(id, agentId)
              pushStep(id, {
                kind: 'done',
                ...(turnId ? { turnId } : {}),
                ...(agentId ? { agentId } : {}),
                ...(name ? { who: name } : {}),
                text:
                  reason === 'paused'
                    ? `⚠️ ${name ?? 'Agent'} is paused — it is not processing messages.`
                    : reason === 'busy'
                      ? `⚠️ ${name ?? 'Agent'} is busy — try again shortly.`
                      : reason === 'not_participant'
                        ? `⚠️ ${name ?? 'That agent'} is not in this conversation.`
                        : // The machine this conversation ran on no longer serves the agent, and it took its transcript with it.
                          reason === 'content_elsewhere'
                          ? `⚠️ ${name ?? 'Agent'} moved to another machine, which does not have this conversation — start a new one to continue.`
                          : // Its daemon is live but the runtime it launches is not: name the cause the daemon reported.
                            reason === 'start_failed'
                            ? `⚠️ ${name ?? 'Agent'} could not start${detail ? ` — ${detail}` : ' — check the daemon logs.'}`
                            : // The daemon answered but faulted taking the turn in (a full disk): a fault, not contention.
                              reason === 'admission_failed'
                              ? `⚠️ ${name ?? 'Agent'} could not take the message${detail ? ` — ${detail}` : ' — check the daemon logs.'}`
                              : // The daemon is live, but the message could not be posted to the conversation this session started in.
                                reason === 'integration_delivery_failed'
                                ? `⚠️ ${name ?? 'Agent'} did not run — your message could not be posted to the conversation this session came from.`
                                : `⚠️ ${name ?? 'Agent'} is unavailable — no live daemon is serving it.`
              })
              if (lanesOf(id).length === 0) {
                reconnectAttempts.current.delete(id)
                if (!openAcceptedSteerLane(id)) setBusy(id, false)
              }
            }
            ws.onmessage = (e) => {
              let m: {
                type?: string
                conversationId?: string
                participants?: WebchatParticipant[]
                output?: WebchatOutput
                done?: WebchatDone
                ack?: {
                  accepted?: boolean
                  reason?: string
                  detail?: string
                  turnId?: string
                  agentId?: string
                  generation?: number
                  steered?: boolean
                  postId?: string
                }
                post?: WebchatPost
                agentIds?: string[]
                initiator?: string
                update?: WebchatImageUpdate
                suggestion?: WebchatPromptSuggestion
                refused?: { op?: string; agentId?: string; reason?: string }
                features?: string[]
              }
              try {
                m = JSON.parse(String(e.data))
              } catch {
                return
              }
              // The post a sent message is recorded under: this copy retires by it (webchat-transcript-refresh.md §3).
              const ackPost = m.type === 'ack' && m.ack?.accepted !== false ? m.ack : undefined
              if (ackPost?.postId && ackPost.turnId) {
                const { turnId: postTurn, postId } = ackPost as { turnId: string; postId: string }
                mutateSteps(id, (steps) =>
                  steps.some((step) => step.kind === 'msg' && step.turnId === postTurn && step.postId !== postId)
                    ? steps.map((step) =>
                        step.kind === 'msg' && step.turnId === postTurn ? { ...step, postId } : step
                      )
                    : steps
                )
              }
              if (m.type === 'ready') {
                const features = Array.isArray(m.features) ? m.features : []
                conn.features = features
                setRelayFeaturesBy((cur) =>
                  cur[id]?.join('\n') === features.join('\n') ? cur : { ...cur, [id]: features }
                )
                if (m.participants?.length) {
                  rosterAgentIds.current.set(
                    id,
                    m.participants.map((p) => p.agentId)
                  )
                  const pending = pendingTurnFrames.current.get(id)
                  if (
                    pending?.relayTargets &&
                    pending.turnId === pendingTurnIds.current.get(id) &&
                    busyRef.current[id]
                  ) {
                    let added = false
                    for (const participant of m.participants) {
                      const key = laneKey(id, participant.agentId)
                      if (streamCursors.current.has(key) || finishedFor(id, pending.turnId)?.has(participant.agentId))
                        continue
                      streamCursors.current.set(key, createWebchatCursor<WebchatOutput, WebchatDone>(pending.turnId))
                      added = true
                    }
                    if (added) syncBusyLanes(id)
                  }
                  // A roster-less send may have reached several agents, so never resend it as a single-target copy.
                  if (pending?.relayTargets && m.participants.length > 1) pendingTurnFrames.current.delete(id)
                }
                if (typeof m.conversationId === 'string') {
                  conn.conversationId = m.conversationId
                  conversationIds.current.set(id, m.conversationId)
                  setPgSessions((current) => {
                    const session = current[id]
                    if (!session) return current
                    // Adopt the verified roster: names were seeded at open
                    // (openPlayground) — keep them; a resume without seeds falls
                    // back to short ids until the detail view resolves names.
                    const verified = m.participants
                    const participants =
                      verified && verified.length > 1
                        ? verified.map((p) => ({
                            agentId: p.agentId,
                            name:
                              session.participants?.find((x) => x.agentId === p.agentId)?.name ?? p.agentId.slice(0, 8),
                            ...(p.primary ? { primary: true } : {})
                          }))
                        : session.participants
                    return {
                      ...current,
                      [id]: {
                        ...session,
                        channelId: m.conversationId!,
                        ...(participants ? { participants } : {})
                      }
                    }
                  })
                }
                conn.probeIds = m.participants?.length ? m.participants.map((p) => p.agentId) : [agentId]
                resolve(ws)
                resendUnackedSteers(ws)
                if (resumeStream && busyRef.current[id]) {
                  sendResume(ws)
                } else if (probeOnReady) {
                  // Cold-load discovery: each verified participant's daemon names a still-streaming turn (see 'attached'); idle ones refuse quietly.
                  probeAttach(id)
                }
              } else if (m.type === 'output') {
                if (m.output) receiveOutput(id, m.output)
              } else if (m.type === 'done') {
                if (m.done) receiveDone(id, m.done)
              } else if (m.type === 'post' && m.post?.author.kind === 'agent') {
                const agentId = m.post.author.agentId
                const post = m.post
                // This lane's own reply post while cold-attached: keep the canonical
                // postId as that turn's retirement anchor. An agent-initiated post is
                // a DIFFERENT turn's reply and must not anchor the attached one.
                const coldKey = laneKey(id, agentId)
                const image = post.image
                if (image) {
                  // A shared image is its own post: one card per postId, whether this copy or its live event lands first.
                  const toolSessionId =
                    agentSessionIds.current.get(id)?.get(agentId) ?? agentSessionIds.current.get(id)?.get('')
                  const who = participantName(id, agentId)
                  mutateSteps(id, (steps) =>
                    upsertImageStep(
                      steps,
                      stampStep({
                        kind: 'done',
                        turnId: post.postId,
                        segmentId: post.postId,
                        postId: post.postId,
                        agentId,
                        ...(who ? { who } : {}),
                        ...(post.thread ? { thread: post.thread } : {}),
                        text: post.text,
                        sharedImage: image,
                        ...(toolSessionId ? { toolSessionId } : {})
                      })
                    )
                  )
                }
                const cold = m.initiator === 'agent' || image ? undefined : coldAttached.current.get(coldKey)
                if (cold) {
                  cold.postId = post.postId
                  anchorColdTurn(id, coldKey)
                }
                // Agent-initiated turn (another participant's sendMessage/lineage-reply
                // wake, #753): it never streamed output/done to this socket, so the
                // completed post IS its first and only rendering here. A human-initiated
                // turn already streamed it and only needs the anchor above.
                // Keyed by postId so a daemon re-broadcast (inbox replay, relay fan-out
                // echo) upserts instead of duplicating the step.
                if (m.initiator === 'agent' && !image)
                  mutateSteps(id, (steps) =>
                    steps.some((step) => step.postId === post.postId)
                      ? steps
                      : [
                          ...steps,
                          stampStep({
                            kind: 'done',
                            turnId: post.postId,
                            // Saved before this frame arrives: its row retires this step by `postId` (#753).
                            postId: post.postId,
                            // A thread read, which carries its start only on success, retires it even when that row is outside its page.
                            ...(post.thread ? { laneDoneAtMs: Date.now() } : {}),
                            agentId,
                            ...(participantName(id, agentId) ? { who: participantName(id, agentId) } : {}),
                            text: post.text,
                            ...(post.taskLink ? { taskLink: post.taskLink } : {}),
                            ...(post.taskReply ? { taskReply: post.taskReply } : {}),
                            ...(post.thread ? { thread: post.thread } : {})
                          })
                        ]
                  )
              } else if (m.type === 'image_update' && m.update?.postId) {
                const update = m.update
                publishImageState(update.postId, {
                  original: update.original,
                  revision: update.revision,
                  ...(update.download ? { download: update.download } : {})
                })
                mutateSteps(id, (steps) => applyImageUpdateToSteps(steps, update))
              } else if (m.type === 'prompt_suggestion' && m.suggestion) {
                setSuggestion(id, m.suggestion.text ?? undefined, m.suggestion.thread)
              } else if (m.type === 'ack' && m.ack?.turnId && steerTurns.current.get(id)?.has(m.ack.turnId)) {
                settleSteerAck(id, m.ack.turnId, m.ack)
              } else if (m.type === 'ack' && m.ack?.accepted !== false) {
                let key = cursorKeyFor(id, m.ack?.agentId)
                // The relay may target participants the client did not lane (a
                // resumed conversation without a local roster): admit the lane
                // on its ack so the reply stream binds instead of dropping.
                const ackAgentId = m.ack?.agentId
                const ackTurnId = m.ack?.turnId
                if (
                  !key &&
                  ackAgentId &&
                  ackTurnId &&
                  admitsLane(ackAgentId, ackTurnId, pendingTurnIds.current.get(id), finishedFor(id, ackTurnId))
                ) {
                  key = laneKey(id, ackAgentId)
                  streamCursors.current.set(key, createWebchatCursor<WebchatOutput, WebchatDone>(ackTurnId))
                  syncBusyLanes(id)
                }
                const cursor = key ? streamCursors.current.get(key) : undefined
                if (cursor && m.ack?.turnId) bindWebchatTurn(cursor, m.ack.turnId)
              } else if (m.type === 'attached') {
                // A probe hit recreates the turn's lane at the daemon's generation, restores busy and resumes from the start; a miss is the idle answer.
                const a = m.ack
                // Any other verdict for that agent ends a turn this tab could only see, not stream.
                if (typeof a?.agentId === 'string')
                  markUnstreamed(id, a.agentId, a.accepted === false && a.reason === 'stream_gap')
                if (a?.accepted === true && typeof a.turnId === 'string' && typeof a.agentId === 'string') {
                  const key = laneKey(id, a.agentId)
                  if (!streamCursors.current.has(key) && !finishedFor(id, a.turnId)?.has(a.agentId)) {
                    const cursor = createWebchatCursor<WebchatOutput, WebchatDone>(a.turnId)
                    bindWebchatTurn(cursor, a.turnId)
                    if (typeof a.generation === 'number') cursor.resumeGeneration = a.generation
                    streamCursors.current.set(key, cursor)
                    // No local prompt step to reconcile against — the reply post frame
                    // will name this turn's retirement anchor (see `coldAttached`).
                    coldAttached.current.set(key, { turnId: a.turnId })
                    syncBusyLanes(id)
                    setBusy(id, true)
                    sendLaneResume(ws, key)
                  }
                }
              } else if (m.type === 'resumed' && m.ack?.accepted !== false) {
                const key = cursorKeyFor(id, m.ack?.agentId)
                const cursor = key ? streamCursors.current.get(key) : undefined
                if (cursor && m.ack?.turnId) bindWebchatTurn(cursor, m.ack.turnId)
                if (key) pendingTurnFrames.current.get(id)?.attaching?.delete(key)
                if (key) stallResumes.current.delete(key)
                reconnectAttempts.current.delete(id)
              } else if (m.type === 'resumed' && m.ack?.accepted === false) {
                const key = cursorKeyFor(id, m.ack?.agentId)
                // No daemon link yet (the outage the resume probes) or a newer tab's resume: keep the lane for the next try.
                const transient = m.ack.reason === 'stream_stale' || m.ack.reason === 'no_agent'
                if (key && stallResumes.current.delete(key) && transient) return
                const pending = pendingTurnFrames.current.get(id)
                if (key && pending?.resentOn === ws && pending.attaching?.has(key)) {
                  pending.attaching.delete(key)
                  // The attach after a `busy` copy found no stream: that `busy` was the daemon's real verdict (drain / queue full), not a duplicate — report it as such.
                  if (m.ack.reason === 'stream_not_found') {
                    rejectLane(m.ack.agentId, pending.turnId, 'busy')
                    return
                  }
                }
                const awaitingAdmission =
                  m.ack.reason === 'stream_not_found' && !(key ? streamCursors.current.get(key)?.turnId : undefined)
                if (awaitingAdmission) scheduleResumeRetry(ws)
                else
                  failStream(
                    id,
                    m.ack.reason === 'stream_gap'
                      ? 'Some response updates could not be recovered — refresh to load the complete response.'
                      : 'The response could not be resumed — refresh to load its latest state.'
                  )
              } else if (
                m.type === 'ack' &&
                m.ack?.accepted === false &&
                m.ack.reason === 'busy' &&
                m.ack.turnId !== undefined &&
                pendingTurnFrames.current.get(id)?.resentOn === ws &&
                pendingTurnFrames.current.get(id)?.turnId === m.ack.turnId
              ) {
                // `busy` for our re-sent copy is ambiguous — a stream this turn already opened (the original was admitted, its ack lost), or a real drain / queue-full refusal — so try to attach; the `resumed` verdict settles which it was.
                const key = cursorKeyFor(id, m.ack.agentId)
                const pending = pendingTurnFrames.current.get(id)
                if (key && pending) {
                  ;(pending.attaching ??= new Set()).add(key)
                  sendLaneResume(ws, key)
                }
              } else if (m.type === 'ack' && m.ack?.accepted === false) {
                rejectLane(m.ack.agentId, m.ack.turnId, m.ack.reason, m.ack.detail)
              } else if (m.type === 'resync') {
                // A participant's daemon relinked to the relay: replay what it streamed while unlinked.
                const agentIds = Array.isArray(m.agentIds) ? m.agentIds : undefined
                for (const key of lanesOf(id)) {
                  const laneAgent = laneAgentId(key)
                  if (agentIds && laneAgent && !agentIds.includes(laneAgent)) continue
                  resumeStalledLane(ws, key)
                }
              } else if (m.type === 'new_session' && m.ack) {
                newSessionCalls.current.get(id)?.(newSessionVerdict(m.ack))
              } else if (m.type === 'refused' && m.refused?.reason) {
                // A runtime change the agent refused: only this browser is told, and the reason names who may make it.
                pushStep(id, { kind: 'notice', text: `🔒 ${m.refused.reason}`, standing: true })
              } else if (m.type === 'error') {
                // A single-participant relay answers a resume it cannot deliver this way; resync or the watchdog retries.
                const stalled = [...stallResumes.current].find((key) => key.startsWith(laneKey(id)))
                if (stalled !== undefined) {
                  stallResumes.current.delete(stalled)
                  return
                }
                // An idle transcript takes no warning (an older relay answers the attach probe with an error).
                if (busyRef.current[id]) failStream(id, 'Connection error.')
              }
            }
            if (conns.current.get(id) === conn) conn.ws = ws
          })
          .catch((err) => {
            if (conn.closing || closingAll.current) return reject(err)
            dropSelf() // URL/token resolution failed — drop the poisoned entry so a retry rebuilds
            if (busyRef.current[id] && resumeId) scheduleReconnect()
            reject(err) // settle `ready` so pgSend's .catch clears the busy flag
          })
      })
      // `ws` is assigned once the URL/token resolve; a placeholder keeps the map
      // entry stable so a rapid second send reuses this same pending connection.
      const conn: Conn = { ready, ...(resumeId ? { conversationId: resumeId } : {}) }
      conns.current.set(id, conn)
      return conn
    },
    [activeOrg, deltaBuffer, failStream, receiveDone, receiveOutput, pushStep, setBusy, probeAttach, markUnstreamed]
  )

  const openPlayground = useCallback(
    (
      da: Agent,
      members?: Agent[],
      options?: { worktree?: boolean; conversationId?: string; coordinator?: boolean }
    ): string => {
      const id = newPlaygroundSessionId(da.id)
      if (options?.conversationId) conversationIds.current.set(id, options.conversationId)
      if (da.workspace && isGitWorkspace(da.workspace)) {
        stagedWorktree.current.set(id, options?.worktree ?? da.workspace.worktree === true)
      }
      // The roster is fixed at creation (webchat-multi-agents.md §3.1): the
      // first pick is the primary; there is no add/remove after the first send.
      const roster = [da, ...(members ?? []).filter((m) => m.id !== da.id)]
      if (roster.length > 1) {
        rosterAgentIds.current.set(
          id,
          roster.map((a) => a.id)
        )
        rosterNames.current.set(id, new Map(roster.map((a) => [a.id, agentLabel(a)])))
      }
      setPgSessions((cur) => {
        return {
          ...cur,
          [id]: {
            id,
            title: `${t('chat')} · ` + roster.map((a) => agentLabel(a)).join(', '),
            ...liveActivityStamp(),
            status: 'online',
            platform: 'playground',
            channel: CHAT_SOURCE_NAME,
            user: '@you',
            agentId: da.id,
            agentName: agentLabel(da),
            ...(roster.length > 1
              ? {
                  participants: roster.map((a, i) => ({
                    agentId: a.id,
                    name: agentLabel(a),
                    ...(i === 0 ? { primary: true } : {})
                  }))
                }
              : {}),
            model: da.model,
            runtime: da.runtime,
            runtimePending: !!da.modelSelection,
            permissionMode: da.permissionMode,
            duration: 'live',
            tokens: '0',
            cost: '—',
            toolCount: '0',
            statusLabel: 'Live',
            steps: [],
            ...(options?.coordinator ? { coordinator: true as const } : {})
          }
        }
      })
      setPgInput(id, '')
      setPgImage(id)
      setBusy(id, false)
      // Warm the socket so the first turn is snappy. Swallow its ready rejection here —
      // a token-mint failure (e.g. no relay pool configured → 503) is surfaced on the
      // actual send in pgSend; an unhandled warm-connect rejection would just noise logs.
      connect(id, da.id, options?.conversationId).ready.catch(() => {})
      return id
    },
    [connect, setPgImage, setPgInput, setBusy, t]
  )

  const dropConn = useCallback((id: string): void => {
    const existing = conns.current.get(id)
    if (!existing) return
    existing.closing = true
    if (existing.reconnectTimer) window.clearTimeout(existing.reconnectTimer)
    existing.ws?.close()
    conns.current.delete(id)
  }, [])

  // The relay caches the roster it verified at connect, so a join or removal rebuilds the socket for a fresh rc/verify.
  const reverifyRoster = useCallback(
    (id: string, primaryId: string, conversationId: string): void => {
      dropConn(id)
      connect(id, primaryId, conversationId).ready.catch(() => {})
    },
    [connect, dropConn]
  )

  const pgDiscard = useCallback(
    (id: string): void => {
      pendingDials.current.get(id)?.()
      dropConn(id)
      setPgSessions((cur) => {
        if (!(id in cur)) return cur
        const { [id]: _discarded, ...rest } = cur
        return rest
      })
    },
    [dropConn]
  )

  const pgAddAgent = useCallback(
    async (id: string, added: Agent): Promise<boolean> => {
      const orgId = activeOrg?.id
      const session = pgSessions[id]
      const primaryId = session?.agentId
      if (!orgId || !primaryId) return false
      // Already there — nothing to join, but not a failure either.
      if (primaryId === added.id || session.participants?.some((p) => p.agentId === added.id)) return true
      if (busyRef.current[id]) {
        pushStep(id, { kind: 'done', text: '⚠️ Wait for the current reply to finish before adding an agent.' })
        return false
      }
      const conversationId = conversationIds.current.get(id)
      if (conversationId) {
        try {
          await addWebchatConversationAgent(orgId, conversationId, added.id)
        } catch (err) {
          pushStep(id, {
            kind: 'done',
            text: `⚠️ ${err instanceof ApiError ? err.message : `Could not add ${agentLabel(added)}.`}`
          })
          return false
        }
      }
      const ids = rosterAgentIds.current.get(id) ?? [primaryId]
      if (!ids.includes(added.id)) rosterAgentIds.current.set(id, [...ids, added.id])
      const names = rosterNames.current.get(id) ?? new Map<string, string>()
      if (!names.size && session.agentName) names.set(primaryId, session.agentName)
      names.set(added.id, agentLabel(added))
      rosterNames.current.set(id, names)
      setPgSessions((cur) => {
        const s = cur[id]
        if (!s || !s.agentId) return cur
        const base = s.participants ?? [{ agentId: s.agentId, name: s.agentName ?? '', primary: true }]
        if (base.some((p) => p.agentId === added.id)) return cur
        return {
          ...cur,
          [id]: {
            ...s,
            title: s.participants ? s.title : `${t('chat')} · ${s.agentName ?? ''}, ${agentLabel(added)}`,
            participants: [...base, { agentId: added.id, name: agentLabel(added) }]
          }
        }
      })
      if (conversationId) reverifyRoster(id, primaryId, conversationId)
      return true
    },
    [activeOrg, pgSessions, reverifyRoster, pushStep, t]
  )

  const pgRemoveAgent = useCallback(
    async (id: string, agentId: string): Promise<boolean> => {
      const orgId = activeOrg?.id
      const session = pgSessions[id]
      const primaryId = session?.agentId
      if (!orgId || !primaryId || primaryId === agentId) return false
      const removed = session.participants?.find((p) => p.agentId === agentId)
      if (!removed) return true
      if (busyRef.current[id] || (pgQueueRef.current[id]?.length ?? 0) > 0) {
        pushStep(id, { kind: 'done', text: '⚠️ Wait for the current reply to finish before removing an agent.' })
        return false
      }
      const conversationId = conversationIds.current.get(id)
      if (conversationId) {
        try {
          await removeWebchatConversationAgent(orgId, conversationId, agentId)
        } catch (err) {
          pushStep(id, {
            kind: 'done',
            text: `⚠️ ${err instanceof ApiError ? err.message : `Could not remove ${removed.name}.`}`
          })
          return false
        }
      }
      const ids = rosterAgentIds.current.get(id)
      if (ids)
        rosterAgentIds.current.set(
          id,
          ids.filter((a) => a !== agentId)
        )
      rosterNames.current.get(id)?.delete(agentId)
      setPgSessions((cur) => {
        const s = cur[id]
        if (!s?.participants) return cur
        return { ...cur, [id]: { ...s, participants: s.participants.filter((p) => p.agentId !== agentId) } }
      })
      if (conversationId) reverifyRoster(id, primaryId, conversationId)
      return true
    },
    [activeOrg, pgSessions, reverifyRoster, pushStep]
  )

  /** Put one turn on the wire NOW. The composer read / busy check / queueing live
   *  in pgSend; the queue dispatcher calls this directly with the captured args. */
  const sendTurn = useCallback(
    (
      id: string,
      agentForId: string,
      text: string,
      image: SessionImage | undefined,
      conversationId?: string,
      knownParticipants?: Array<{ agentId: string; name: string; primary?: boolean }>,
      commandPick?: { agentId: string; name: string },
      files?: WebchatFileAttachment[],
      thread?: string,
      composer?: boolean
    ): void => {
      const requestedTurnId = randomUuid()
      if (composer) composerTurns.current.set(`${id}\n${requestedTurnId}`, text)
      // The files' marker is what the reloaded transcript row shows, so the optimistic step reads the same.
      const marker = filesMarker(files ?? [])
      const shown = marker ? (text ? `${text}\n${marker}` : marker) : text
      // A task's page has no threads: a continuation's message and answer stay on its own timeline, unless its page draws threads.
      const shownIn =
        thread && (!sessionTargets.current.has(id) || threadedTargets.current.has(id)) ? thread : undefined
      if (thread) turnThreads.current.set(`${id}\n${requestedTurnId}`, thread)
      pushStep(id, {
        kind: 'msg',
        who: '@you',
        turnId: requestedTurnId,
        text: shown,
        ...(image ? { image } : {}),
        ...(files?.some((file) => file.preview)
          ? { images: files.flatMap((file) => (file.preview ? [{ ...file.preview, name: file.name }] : [])) }
          : {}),
        ...(shownIn ? { thread: shownIn } : {})
      })
      setBusy(id, true)
      pendingTurnIds.current.set(id, requestedTurnId)
      finishedTurnLanes.current.delete(id)
      if (conversationId) conversationIds.current.set(id, conversationId)
      reconnectAttempts.current.delete(id)
      // First send of a fresh conversation mints a real session on the daemon. The SSE
      // start-milestone is the immediate signal, but it can be delayed/buffered in some
      // setups (leaving the getting-started "first conversation" tick to the 60s poll) —
      // so nudge the session lists shortly after the send lands.
      const isNewConversation = !conversationId && !conversationIds.current.get(id)
      const putOnWire = (ws: WebSocket): void => {
        if (
          files?.some((file) => file.preview) &&
          !conns.current.get(id)?.features?.includes(WEBCHAT_UPLOADS_FEATURE)
        ) {
          // A lane's reply goes back to its thread's draft, which its conversation's socket names.
          const draftId = shownIn ? `${threadLanes.current.get(id)?.owner ?? id}#${shownIn}` : id
          setPgInput(draftId, [text, pgDrafts.current[draftId]].filter(Boolean).join('\n\n'))
          if (image) setPgImage(draftId, image)
          setPgFiles(draftId, (staged) => [
            ...staged,
            ...files.map((attachment) => ({
              key: attachment.uploadId,
              name: attachment.name,
              size: attachment.size,
              status: 'ready' as const,
              attachment,
              preview: attachment.preview
            }))
          ])
          mutateSteps(id, (steps) => steps.filter((step) => step.turnId !== requestedTurnId))
          pushStep(id, {
            kind: 'done',
            turnId: requestedTurnId,
            text: 'Image uploads need an updated chat relay. Your draft has been kept; nothing was sent.'
          })
          pendingTurnFrames.current.delete(id)
          pendingTurnIds.current.delete(id)
          dropLanes(id)
          setBusy(id, false)
          return
        }
        // Resolve targets after the handshake, which may be the first source of the conversation's roster.
        const session = pgSessions[id]
        const roster = resolveRoster(session?.participants, knownParticipants, rosterAgentIds.current.get(id), (a) =>
          rosterNames.current.get(id)?.get(a)
        )
        if (!session && knownParticipants && knownParticipants.length > 1 && !rosterNames.current.has(id)) {
          rosterNames.current.set(id, new Map(knownParticipants.map((p) => [p.agentId, p.name])))
        }
        const typed = typedMentionIds(roster, text)
        const commandTarget =
          commandPick &&
          roster.some((p) => p.agentId === commandPick.agentId) &&
          leadingCommandToken(text) === commandPick.name &&
          !typed.includes(commandPick.agentId)
            ? [commandPick.agentId]
            : []
        const mentions = [...typed, ...commandTarget]
        const targets =
          roster.length > 1
            ? mentions.length
              ? mentions
              : roster.map((p) => p.agentId)
            : (rosterAgentIds.current.get(id) ?? [agentForId])
        // A bare message mentions every member; explicit mentions narrow its targets.
        const sentMentions = wireMentions(roster, mentions)
        for (const target of targets) {
          streamCursors.current.set(
            laneKey(id, target),
            createWebchatCursor<WebchatOutput, WebchatDone>(requestedTurnId)
          )
        }
        syncBusyLanes(id)
        const frame = JSON.stringify({
          text,
          turnId: requestedTurnId,
          ...(roster.length > 1 ? { mentions: sentMentions, targets } : {}),
          ...(image ? { attachments: [image] } : {}),
          ...(files?.length ? { files } : {}),
          // Runtime staging is a single-agent affordance — multi-agent conversations expose no runtime controls (§9.1/§9.3).
          ...(roster.length <= 1 && stagedRuntime.current.get(id) ? { runtime: stagedRuntime.current.get(id) } : {}),
          ...(roster.length <= 1 && stagedWorktree.current.has(id) ? { worktree: stagedWorktree.current.get(id) } : {}),
          ...(thread ? { thread } : {}),
          ...browserTimeZone()
        })
        // Re-send only one-target turns; retrying several targets could duplicate the relay's canonical post.
        if (targets.length <= 1)
          pendingTurnFrames.current.set(id, { turnId: requestedTurnId, frame, relayTargets: roster.length <= 1 })
        else pendingTurnFrames.current.delete(id)
        ws.send(frame)
        if (isNewConversation) setTimeout(refreshSessions, 2500)
      }
      const reportUnsent = (err: unknown): void => {
        // A 503 from the token mint means the CP has no relay pool configured — the agent may be perfectly healthy, so name the real cause instead of "unreachable".
        const noRelay = err instanceof ApiError && err.status === 503
        // A 409 from the conversation mint names the exact blocker (an agent's daemon lacking multi-agent webchat support) — surface it verbatim.
        const conflict = err instanceof ApiError && err.status === 409 ? err.message : undefined
        // A 404 on a RESUME is the CP refusing this account the conversation (private to its owner, or a roster member out of view) — not an unreachable agent.
        const notYours = Boolean(conversationId) && err instanceof ApiError && err.status === 404
        pushStep(id, {
          kind: 'done',
          turnId: requestedTurnId,
          text: noRelay
            ? '⚠️ Chat relay not configured — set PUBLIC_RELAY_URL on the control plane.'
            : conflict
              ? `⚠️ ${conflict}`
              : notYours
                ? '⚠️ You can’t continue this conversation — it is private to the person who started it, or includes an agent you can’t view.'
                : `⚠️ ${WEBCHAT_CONNECT_FAILED}`
        })
        pendingTurnFrames.current.delete(id)
        dropLanes(id)
        setBusy(id, false)
      }
      // Drop a connection whose dial died under this turn. Its handlers go first: the close would otherwise clear the composer's busy flag out from under the rebuild that replaces it.
      const abandon = (conn: Conn): void => {
        conn.closing = true
        failVoiceCalls(conn)
        if (conn.reconnectTimer) window.clearTimeout(conn.reconnectTimer)
        if (conn.ws) {
          conn.ws.onclose = null
          conn.ws.onerror = null
          conn.ws.close()
        }
        if (conns.current.get(id) === conn) conns.current.delete(id)
      }
      let cancelled = false
      let retryTimer: number | undefined
      let activeConn: Conn
      const cancelDial = (): void => {
        cancelled = true
        if (retryTimer !== undefined) window.clearTimeout(retryTimer)
        abandon(activeConn)
        pendingDials.current.delete(id)
      }
      pendingDials.current.set(id, cancelDial)
      // Retry only before sending; stream recovery owns frames that may already have reached the server.
      const putThrough = (conn: Conn, attempt: number): void => {
        activeConn = conn
        let onWire = false
        conn.ready
          .then((ws) => {
            if (cancelled || closingAll.current) return
            pendingDials.current.delete(id)
            onWire = true
            putOnWire(ws)
          })
          .catch((err) => {
            if (cancelled || closingAll.current) return
            if (onWire || err instanceof ApiError || attempt >= WEBCHAT_RECONNECT_MAX_ATTEMPTS) {
              if (!onWire) abandon(conn)
              pendingDials.current.delete(id)
              return reportUnsent(err)
            }
            abandon(conn)
            setBusy(id, true)
            const delay = Math.min(WEBCHAT_RECONNECT_MAX_MS, WEBCHAT_RECONNECT_BASE_MS * 2 ** attempt)
            retryTimer = window.setTimeout(() => {
              retryTimer = undefined
              if (!cancelled && !closingAll.current) putThrough(connect(id, agentForId, conversationId), attempt + 1)
            }, delay)
          })
      }
      putThrough(connect(id, agentForId, conversationId), 0)
    },
    [
      pgSessions,
      connect,
      pushStep,
      setBusy,
      refreshSessions,
      setPgInput,
      setPgFiles,
      setPgImage,
      mutateSteps,
      dropLanes
    ]
  )

  /** Send a message INTO the running turn (#1847). The step lands at once as a steer; no lane
   *  is opened — the ack says whether the daemon steered it, ran it as its own turn because the
   *  turn had ended, or refused it (then it goes back to the queue). */
  const sendSteer = useCallback(
    (id: string, agentForId: string, text: string, seq: number, conversationId?: string): void => {
      const turnId = randomUuid()
      const steer: PendingSteer = {
        agentId: agentForId,
        text,
        seq,
        frame: JSON.stringify({ text, turnId, steer: true, ...browserTimeZone() }),
        ...(conversationId ? { conversationId } : {})
      }
      const bucket = steerTurns.current.get(id) ?? new Map<string, PendingSteer>()
      bucket.set(turnId, steer)
      steerTurns.current.set(id, bucket)
      pushStep(id, { kind: 'msg', who: '@you', turnId, text, steer: true })
      if (conversationId) conversationIds.current.set(id, conversationId)
      const conn = connect(id, agentForId, conversationId)
      conn.ready
        .then((ws) => {
          // A verdict or a socket close may already have settled it while the socket was opening.
          if (steerTurns.current.get(id)?.get(turnId) !== steer || steer.sentOn) return
          steer.sentOn = ws
          ws.send(steer.frame)
        })
        .catch(() => {
          if (steerTurns.current.get(id)?.get(turnId) === steer) requeueSteer(id, turnId, steer)
        })
    },
    [connect, pushStep, requeueSteer]
  )

  /** The daemon's verdict on a steer (see sendSteer). */
  const settleSteerAck = useCallback(
    (
      id: string,
      turnId: string,
      ack: { accepted?: boolean; reason?: string; detail?: string; agentId?: string; steered?: boolean }
    ): void => {
      const steer = steerTurns.current.get(id)?.get(turnId)
      if (!steer) return
      if (ack.accepted === false) {
        // `busy` is the daemon's DEFINITE refusal of a steer (a copy of one it holds or already
        // ran is answered differently), so only here does the text become a fresh queued turn.
        if (ack.reason === 'busy') {
          requeueSteer(id, turnId, steer)
          return
        }
        steerTurns.current.get(id)?.delete(turnId)
        mutateSteps(id, (steps) => steps.filter((s) => s.turnId !== turnId))
        const name = participantName(id, ack.agentId)
        pushStep(id, {
          kind: 'done',
          turnId,
          text:
            ack.reason === 'paused'
              ? `⚠️ ${name ?? 'Agent'} is paused — it is not processing messages.`
              : `⚠️ ${name ?? 'Agent'} could not take the message${ack.detail ? ` — ${ack.detail}` : '.'}`
        })
        return
      }
      // Steered: the step keeps its mark and the running lane keeps streaming; its own `done`
      // may have landed already (the daemon emits it inside admission) or is harmless later.
      if (ack.steered) {
        steerTurns.current.get(id)?.delete(turnId)
        markSteered(id, turnId)
        return
      }
      // Not steered while an older lane is still open: the daemon ran this message as its own turn
      // (or, behind an older relay, decided alone). Its lane opens once that lane retires — an ack
      // that outran the older turn's replayed `done` must not be forgotten with it — and until
      // then this turn's own frames still admit a lane lazily (pendingTurnIdFor).
      if (lanesOf(id).length > 0) {
        steer.acceptedAsTurn = true
        steer.acceptedAgentId = ack.agentId
        return
      }
      // The turn had already ended: this message runs as its own turn, so open its lane. A copy
      // re-sent after a reconnect may find that turn already streaming or finished — the resume
      // pulls its replay from the daemon instead of waiting on frames that went out before.
      openSteerTurnLane(id, turnId, steer, ack.agentId, steer.resent === true)
    },
    [markSteered, mutateSteps, openSteerTurnLane, participantName, pushStep, requeueSteer]
  )

  /** Deliver one turn's worth of input: steer the live turn, queue behind what is
   *  already waiting, or send now. Shared by the composer and by a notice the
   *  conversation itself has to speak, which owns no draft and no attachment. */
  const submitTurn = useCallback(
    (
      id: string,
      agentForId: string,
      text: string,
      image: SessionImage | undefined,
      conversationId?: string,
      knownParticipants?: Array<{ agentId: string; name: string; primary?: boolean }>,
      commandPick?: { agentId: string; name: string },
      files?: WebchatFileAttachment[],
      thread?: string,
      composer?: boolean
    ) => {
      // Queue while a turn streams (Claude Code-style) — and also while older
      // queued messages are still waiting for the dispatcher, so a send landing
      // between a turn's end and the dispatch of the queue head stays FIFO.
      if (busyRef.current[id] || (pgQueueRef.current[id]?.length ?? 0) > 0) {
        // Steer instead of queue (#1847): the live turn's runtime takes the text at once. Only
        // with nothing already waiting (FIFO), text only (the steer carries no image bytes), and
        // for a single-agent conversation — a roster would need one verdict per participant.
        const roster = knownParticipants?.length ?? rosterAgentIds.current.get(id)?.length ?? 1
        if (
          steerableRef.current[id] &&
          (pgQueueRef.current[id]?.length ?? 0) === 0 &&
          !image &&
          // A steer carries no file links either: the daemon's steer path names attachments without them.
          !files?.length &&
          roster <= 1 &&
          !commandPick &&
          // A message never steers across threads: one in a thread, or into a turn running in one, waits its turn.
          !thread &&
          !turnThreads.current.has(`${id}\n${pendingTurnIds.current.get(id) ?? ''}`)
        ) {
          sendSteer(id, agentForId, text, ++sendSeq.current, conversationId)
          return true
        }
        const queued: QueuedTurn = {
          queueId: randomUuid(),
          seq: ++sendSeq.current,
          text,
          ...(image ? { image } : {}),
          ...(files?.length ? { files } : {}),
          agentId: agentForId,
          ...(commandPick ? { commandPick } : {}),
          ...(conversationId ? { conversationId } : {}),
          ...(knownParticipants ? { participants: knownParticipants } : {}),
          ...(thread ? { thread } : {}),
          ...(composer ? { composer } : {})
        }
        pgQueueRef.current[id] = [...(pgQueueRef.current[id] ?? NO_QUEUE), queued]
        setPgQueueBy((cur) => ({ ...cur, [id]: [...(cur[id] ?? NO_QUEUE), queued] }))
        // A reload empties this queue, so the text must be able to come back to its reply box or composer.
        noteQueuedTurn(queued, threadLanes.current.get(id)?.owner ?? id)
        return true
      }
      sendTurn(id, agentForId, text, image, conversationId, knownParticipants, commandPick, files, thread, composer)
      return true
    },
    [sendSteer, sendTurn]
  )

  const pgSend = useCallback(
    (
      id: string,
      agentForId: string,
      textArg?: string,
      conversationId?: string,
      knownParticipants?: Array<{ agentId: string; name: string; primary?: boolean }>,
      imageArg?: SessionImage,
      commandPick?: { agentId: string; name: string },
      filesArg?: WebchatFileAttachment[]
    ) => {
      const text = String(textArg ?? pgDrafts.current[id] ?? '').trim()
      const image = imageArg ?? pgImageBy[id]
      const staged = pgFilesBy[id] ?? NO_FILES
      // A file still uploading holds the send: the turn may only name bytes the store already has.
      if (!filesArg && staged.some((f) => f.status !== 'ready')) return false
      const files = filesArg ?? staged.flatMap((f) => (f.status === 'ready' && f.attachment ? [f.attachment] : []))
      if (!text && !image && !files.length) return false
      setPgInput(id, '')
      setPgImage(id)
      setPgFiles(id, () => NO_FILES)
      setSuggestion(id)
      return submitTurn(
        id,
        agentForId,
        text,
        image,
        conversationId,
        knownParticipants,
        commandPick,
        files,
        undefined,
        true
      )
    },
    [pgImageBy, pgFilesBy, setPgFiles, setPgImage, setPgInput, setSuggestion, submitTurn]
  )

  /** A line the CONVERSATION speaks, not the person: an approval decision the agent
   *  has to hear about. It must not touch the composer — a half-typed follow-up and
   *  a staged image belong to the owner, and clicking Approve is not a send. */
  const pgNotice = useCallback(
    (
      id: string,
      agentForId: string,
      text: string,
      conversationId?: string,
      knownParticipants?: Array<{ agentId: string; name: string; primary?: boolean }>
    ) => {
      const trimmed = text.trim()
      if (!trimmed) return false
      return submitTurn(id, agentForId, trimmed, undefined, conversationId, knownParticipants)
    },
    [submitTurn]
  )

  /** A message in one thread; the thread panel owns its own draft, so the conversation's composer is untouched. */
  const pgSendThread = useCallback(
    (
      id: string,
      agentForId: string,
      text: string,
      thread: string,
      conversationId?: string,
      image?: SessionImage,
      files?: WebchatFileAttachment[],
      opts?: { lane?: boolean }
    ) => {
      const trimmed = text.trim()
      if ((!trimmed && !image && !files?.length) || !thread) return false
      const on = opts?.lane ? laneFor(id, thread) : id
      return submitTurn(on, agentForId, trimmed, image, conversationId, undefined, undefined, files, thread)
    },
    [submitTurn]
  )
  const getPgTurnThread = useCallback(
    (id: string): string | undefined =>
      pgBusyBy[id] ? turnThreads.current.get(`${id}\n${pendingTurnIds.current.get(id) ?? ''}`) : undefined,
    [pgBusyBy]
  )
  const getPgRelayFeatures = useCallback((id: string) => relayFeaturesBy[id], [relayFeaturesBy])

  // Dispatch the oldest queued message the moment its session's turn ends. The
  // dispatched-set makes the effect idempotent (StrictMode runs effects twice).
  const dispatchedQueueIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    for (const id of Object.keys(pgQueueBy)) {
      // Head comes from the synchronous mirror, NOT the render-time snapshot:
      // a cancel landing after busy cleared but before this effect ran has
      // already removed it from the mirror, and dispatching the snapshot's
      // head would send a message the user watched disappear.
      const next = pgQueueRef.current[id]?.[0]
      if (!next || busyRef.current[id] || dispatchedQueueIds.current.has(next.queueId)) continue
      dispatchedQueueIds.current.add(next.queueId)
      // Forgotten before it goes out, so a reload after this point can never offer a sent reply again.
      forgetQueuedTurn(next.queueId)
      pgQueueRef.current[id] = (pgQueueRef.current[id] ?? NO_QUEUE).filter((q) => q.queueId !== next.queueId)
      setPgQueueBy((cur) => ({ ...cur, [id]: (cur[id] ?? NO_QUEUE).filter((q) => q.queueId !== next.queueId) }))
      sendTurn(
        id,
        next.agentId,
        next.text,
        next.image,
        next.conversationId,
        next.participants,
        next.commandPick,
        next.files,
        next.thread,
        next.composer
      )
    }
  }, [pgQueueBy, pgBusyBy, sendTurn])

  const getPgQueue = useCallback((id: string) => pgQueueBy[id] ?? NO_QUEUE, [pgQueueBy])
  const getPgThreadQueue = useCallback(
    (id: string, root: string): QueuedTurn[] =>
      [...(pgQueueBy[laneId(id, root)] ?? NO_QUEUE), ...(pgQueueBy[id] ?? NO_QUEUE)].filter(
        (queued) => queued.thread === root
      ),
    [pgQueueBy]
  )
  const pgCancelQueued = useCallback((requested: string, queueId: string): void => {
    forgetQueuedTurn(queueId)
    // A thread's reply may wait on a lane of this conversation.
    const id =
      lanesAndOwner(requested).find((sid) => pgQueueRef.current[sid]?.some((q) => q.queueId === queueId)) ?? requested
    pgQueueRef.current[id] = (pgQueueRef.current[id] ?? NO_QUEUE).filter((q) => q.queueId !== queueId)
    setPgQueueBy((cur) => {
      const queue = cur[id]
      if (!queue?.some((q) => q.queueId === queueId)) return cur
      return { ...cur, [id]: queue.filter((q) => q.queueId !== queueId) }
    })
  }, [])

  // A fresh playground has no daemon session for a set_* to bind to — its staged runtime rides the first turn instead.
  const sendRuntimeChange = useCallback(
    (id: string, agentForId: string, conversationId: string | undefined, frame: Record<string, unknown>): void => {
      if (id.startsWith(PG_PREFIX) && !conversationId && !agentSessionIds.current.has(id)) return
      connect(id, agentForId, conversationId)
        .ready.then((ws) => ws.send(JSON.stringify(frame)))
        .catch(() => {})
    },
    [connect]
  )

  /** Switch the session's model (fire-and-forget over the conversation socket). Updates
   *  the local model optimistically so the dropdown reflects the choice at once; the
   *  daemon confirms via the next status frame. */
  const pgSetModel = useCallback(
    (id: string, agentForId: string, model: string, conversationId?: string) => {
      setPgSessions((cur) => (cur[id] ? { ...cur, [id]: sessionAfterModelSelection(cur[id]!, model) } : cur))
      stageRuntimeChange(id, { model })
      sendRuntimeChange(id, agentForId, conversationId, { type: 'set_model', model })
    },
    [sendRuntimeChange, stageRuntimeChange]
  )

  /** Switch the session's reasoning effort (fire-and-forget). Optimistically updates the
   *  local effort so the dropdown reflects the choice at once; the daemon confirms via the
   *  next status frame. */
  const pgSetEffort = useCallback(
    (id: string, agentForId: string, effort: string, conversationId?: string) => {
      setPgSessions((cur) => (cur[id] ? { ...cur, [id]: { ...cur[id]!, effort } } : cur))
      stageRuntimeChange(id, { effort })
      sendRuntimeChange(id, agentForId, conversationId, { type: 'set_effort', effort })
    },
    [sendRuntimeChange, stageRuntimeChange]
  )

  /** Switch the session's composite permission preset (fire-and-forget), optimistic
   * like pgSetEffort. The daemon decomposes Auto before calling ACP. */
  const pgSetPermissionPreset = useCallback(
    (id: string, agentForId: string, permissionPreset: string, conversationId?: string) => {
      setPgSessions((cur) => (cur[id] ? { ...cur, [id]: { ...cur[id]!, permissionMode: permissionPreset } } : cur))
      stageRuntimeChange(id, { permissionMode: permissionPreset })
      sendRuntimeChange(id, agentForId, conversationId, {
        type: 'set_permission_mode',
        permissionMode: permissionPreset
      })
    },
    [sendRuntimeChange, stageRuntimeChange]
  )

  /** Toggle the session's fast mode (fire-and-forget), optimistic like pgSetEffort. */
  const pgSetFast = useCallback(
    (id: string, agentForId: string, fastMode: boolean, conversationId?: string) => {
      setPgSessions((cur) => (cur[id] ? { ...cur, [id]: { ...cur[id]!, fastMode } } : cur))
      stageRuntimeChange(id, { fastMode })
      sendRuntimeChange(id, agentForId, conversationId, { type: 'set_fast', fastMode })
    },
    [sendRuntimeChange, stageRuntimeChange]
  )

  /** Answer an in-band elicitation card (fire-and-forget) — `value: null` is Dismiss.
   *  Deliberately NOT optimistic: the daemon owns the card's outcome and settles it with
   *  the `elicitation_resolved` event, so a refused answer leaves the card answerable. */
  const pgAnswerElicitation = useCallback(
    (id: string, agentForId: string, requestId: string, value: ElicitAnswerValue, conversationId?: string) => {
      connect(id, agentForId, conversationId)
        .ready.then((ws) =>
          ws.send(JSON.stringify({ type: 'elicitation_choice', requestId, value, agentId: agentForId }))
        )
        .catch(() => {})
    },
    [connect]
  )

  /**
   * Forward one MCP App view's request to the daemon and wait for the verdict it answers with.
   *
   * The reply rides the ordinary event stream (`app_rpc_result`) rather than a channel of its
   * own, so it survives what every other webchat event survives — the relay in the middle, a
   * reconnect, a turn ending underneath the frame. `callId` is what correlates the two halves,
   * and the timeout exists because a settled card's answer may never come at all: the frame is
   * told that plainly instead of spinning forever.
   */
  const pgAppRpc = useCallback(
    (
      id: string,
      agentForId: string,
      appId: string,
      rpc: McpAppRpc,
      conversationId?: string
    ): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> => {
      const callId = crypto.randomUUID()
      return new Promise((resolve) => {
        const settle = (outcome: { ok: true; result: unknown } | { ok: false; error: string }): void => {
          if (!appCalls.current.delete(callId)) return
          clearTimeout(timer)
          resolve(outcome)
        }
        const timer = setTimeout(
          () => settle({ ok: false, error: 'the request from this interface timed out' }),
          APP_RPC_TIMEOUT_MS
        )
        appCalls.current.set(callId, settle)
        connect(id, agentForId, conversationId)
          .ready.then((ws) => ws.send(JSON.stringify({ type: 'app_rpc', appId, callId, rpc, agentId: agentForId })))
          .catch(() => settle({ ok: false, error: 'this conversation is not connected' }))
      })
    },
    [connect]
  )

  /** Send one dictated clip on the conversation's open socket and wait for its answer; it opens no socket, and a closed one, the backstop or `signal` reads as `failed`. */
  const pgTranscribe = useCallback((id: string, clip: VoiceClip, signal?: AbortSignal): Promise<VoiceOutcome> => {
    const conn = conns.current.get(id)
    if (!conn || signal?.aborted) return Promise.resolve({ ok: false, reason: 'failed' })
    const callId = crypto.randomUUID()
    return new Promise((resolve) => {
      const settle = (outcome: VoiceOutcome): void => {
        if (!voiceCalls.current.delete(callId)) return
        clearTimeout(timer)
        resolve(outcome)
      }
      const timer = setTimeout(() => settle({ ok: false, reason: 'failed' }), VOICE_CALL_TIMEOUT_MS)
      voiceCalls.current.set(callId, { conn, settle })
      // A clip already on the wire keeps its turn until its answer: ending it here would let the next clip reach a relay and a daemon still busy with this one.
      let sent = false
      signal?.addEventListener('abort', () => !sent && settle({ ok: false, reason: 'failed' }), { once: true })
      conn.ready
        .then((ws) => {
          // A call that ended while the socket was still coming up, by the backstop or because its audio was discarded, sends nothing.
          if (!voiceCalls.current.has(callId)) return
          if (ws.readyState !== WebSocket.OPEN) throw new Error('webchat connection closed')
          ws.send(JSON.stringify({ type: 'transcribe', callId, audio: clip }))
          sent = true
        })
        .catch(() => settle({ ok: false, reason: 'failed' }))
    })
  }, [])

  /** Tell the daemon the reader closed a frame (fire-and-forget) — the daemon settles the card
   *  and stops serving its bridge, and the `app_resolved` event is what renders it inert here. */
  const pgCloseApp = useCallback(
    (id: string, agentForId: string, appId: string, conversationId?: string) => {
      connect(id, agentForId, conversationId)
        .ready.then((ws) => ws.send(JSON.stringify({ type: 'app_close', appId, agentId: agentForId })))
        .catch(() => {})
    },
    [connect]
  )

  /** Send a Fill card's answer; the values go straight onto the socket and the card settles with `fill_resolved`. */
  const pgAnswerFill = useCallback(
    (
      id: string,
      agentForId: string,
      requestId: string,
      answer: FillCardAnswer,
      conversationId?: string
    ): Promise<{ accepted: boolean; reason?: string }> =>
      connect(id, agentForId, conversationId)
        .ready.then((ws) => {
          ws.send(JSON.stringify({ type: 'fill_submit', requestId, ...answer, agentId: agentForId }))
          return { accepted: true }
        })
        .catch(() => ({ accepted: false, reason: 'this conversation is not connected' })),
    [connect]
  )

  /** Ask the daemon for a chat-asked Fill card; it arrives as a `fill_request` event on this socket, or not at all. */
  const pgOpenFill = useCallback(
    (
      id: string,
      agentForId: string,
      requestId: string,
      conversationId?: string
    ): Promise<{ ok: boolean; reason?: string }> =>
      connect(id, agentForId, conversationId)
        .ready.then((ws) => {
          openedFills.current.add(requestId)
          ws.send(JSON.stringify({ type: 'fill_open', requestId, agentId: agentForId }))
          return { ok: true }
        })
        .catch(() => ({ ok: false, reason: 'this conversation is not connected' })),
    [connect]
  )

  // Cancel an unsent dial locally; a running turn clears busy when the daemon confirms cancellation.
  const pgCancel = useCallback(
    (id: string, agentForId: string, conversationId?: string) => {
      const cancelDial = pendingDials.current.get(id)
      if (cancelDial) {
        cancelDial()
        pushStep(id, {
          kind: 'done',
          turnId: pendingTurnIds.current.get(id),
          text: 'Message cancelled before sending.'
        })
        pendingTurnIds.current.delete(id)
        setBusy(id, false)
        return
      }
      // A page that probes the root stops the root's turn, and a thread's too when it sent its turn there: a task may have taken it.
      const root = probeScopes.current.get(id)
      const sentIn = turnThreads.current.get(`${id}\n${pendingTurnIds.current.get(id) ?? ''}`)
      const scopes: Array<string | null | undefined> =
        root === undefined ? [undefined] : sentIn && sentIn !== root ? [root, sentIn] : [root]
      connect(id, agentForId, conversationId)
        .ready.then((ws) => {
          for (const scope of scopes)
            ws.send(JSON.stringify({ type: 'cancel', ...(scope !== undefined ? { thread: scope } : {}) }))
        })
        .catch(() => {})
    },
    [connect, pushStep, setBusy]
  )

  // Request/reply over the conversation socket: the relay answers with a `new_session` frame, else the wait gives up.
  const pgNewSession = useCallback(
    (id: string, agentForId: string, conversationId?: string): Promise<NewSessionVerdict> =>
      new Promise<NewSessionVerdict>((resolve) => {
        const settle = (verdict: NewSessionVerdict) => {
          clearTimeout(timer)
          // A superseded request resolves quietly; only the current one speaks in the conversation.
          if (newSessionCalls.current.get(id) === settle) {
            newSessionCalls.current.delete(id)
            pushStep(id, { kind: 'notice', text: newSessionNotice(verdict), standing: true })
          }
          resolve(verdict)
        }
        const timer = setTimeout(() => settle({ ok: false, reason: 'unavailable' }), NEW_SESSION_TIMEOUT_MS)
        newSessionCalls.current.set(id, settle)
        connect(id, agentForId, conversationId)
          .ready.then((ws) => ws.send(JSON.stringify({ type: 'new_session' })))
          .catch(() => settle({ ok: false, reason: 'unavailable' }))
      }),
    [connect, pushStep]
  )

  // Once the daemon creates the real session, the route switches from the synthetic
  // `pg_…` id to that durable id. Keep resolving the same in-memory session so the
  // active socket and streamed transcript survive the route replacement.
  const getPgSession = useCallback(
    (id: string) => pgSessions[id] ?? Object.values(pgSessions).find((session) => session.realSessionId === id),
    [pgSessions]
  )
  const getPgInput = useCallback((id: string) => pgDrafts.current[id] ?? '', [])
  const getPgImage = useCallback((id: string) => pgImageBy[id], [pgImageBy])
  const isPgBusy = useCallback((id: string) => !!pgBusyBy[id], [pgBusyBy])
  // A turn sent in this thread runs, on its lane or on the conversation's socket.
  const isPgThreadBusy = useCallback(
    (id: string, root: string) =>
      !!pgBusyBy[laneId(id, root)] ||
      (!!pgBusyBy[id] && turnThreads.current.get(`${id}\n${pendingTurnIds.current.get(id) ?? ''}`) === root),
    [pgBusyBy]
  )
  const isPgTurnUnstreamed = useCallback((id: string) => !!unstreamedBy[id], [unstreamedBy])
  const getPgSuggestion = useCallback(
    (id: string, thread?: string) => suggestionBy[suggestionKey(id, thread)],
    [suggestionBy]
  )
  // A playground conversation's steps live on its session row, found by its own id or the session the daemon made of it.
  const getLiveSteps = useCallback(
    (id: string) =>
      (wcSteps[id] ?? (pgSessions[id] ?? pgSessionByRealId(pgSessions, id))?.steps ?? NO_STEPS).filter(
        (step) => !step.hidden
      ),
    [wcSteps, pgSessions]
  )
  // A thread's live steps from its lane and its conversation's socket, each once: both hear an agent's post.
  const getPgThreadSteps = useCallback(
    (id: string, root: string) => threadLiveSteps(getLiveSteps(laneId(id, root)), getLiveSteps(id), root),
    [getLiveSteps]
  )
  const reconcileLiveSteps = useCallback(
    (id: string, persisted: SessionMessageDto[], agentId: string, read?: LiveRetireRead): void => {
      // A thread's read retires its lane's copies too.
      const ids = read?.thread ? [id, laneId(id, read.thread)] : [id]
      setWcSteps((cur) => {
        let next = cur
        for (const sid of ids) {
          const live = next[sid]
          if (!live) continue
          const reconciled = retireLiveOverlay(live, persisted, agentId, read)
          if (reconciled === live) continue
          next = { ...next }
          if (reconciled.length === 0) delete next[sid]
          else next[sid] = reconciled
        }
        return next
      })
      // A playground conversation read through its daemon session retires its steps the same way (webchat-transcript-refresh.md §1).
      setPgSessions((cur) => {
        const session = cur[id]?.realSessionId ? cur[id] : pgSessionByRealId(cur, id)
        if (!session) return cur
        const steps = retireLiveOverlay(session.steps, persisted, agentId, read)
        return steps === session.steps ? cur : { ...cur, [session.id]: { ...session, steps } }
      })
    },
    []
  )
  const pgSessionList = useMemo(() => Object.values(pgSessions), [pgSessions])

  const markSessionTarget = useCallback((id: string, targetSessionId: string = id, threads?: boolean): void => {
    if (threads) threadedTargets.current.add(id)
    const previous = sessionTargets.current.get(id)
    sessionTargets.current.set(id, targetSessionId)
    if (previous === undefined || previous === targetSessionId) return
    // The open socket and its verified roster belong to the previous target, so the next send dials and targets afresh.
    conversationIds.current.delete(id)
    rosterAgentIds.current.delete(id)
    const existing = conns.current.get(id)
    if (!existing) return
    existing.closing = true
    if (existing.reconnectTimer) window.clearTimeout(existing.reconnectTimer)
    existing.ws?.close()
    conns.current.delete(id)
  }, [])

  /** See PlaygroundData.pgAttach. Doubles as socket warming; a live verified socket is re-probed, throttled, since it never hears a turn started elsewhere. */
  const pgAttach = useCallback(
    (requested: string, agentId: string, conversationId: string, thread?: string | null): void => {
      // A thread's stream is asked for on that thread's lane; the root's on the conversation's socket.
      const id = typeof thread === 'string' ? laneFor(requested, thread) : requested
      if (thread !== undefined) probeScopes.current.set(id, thread)
      if (busyRef.current[id]) return
      if (!conversationId) {
        // A marked continuation target dials its own conversation, so its status (and runtime choices) arrive before any send.
        if (sessionTargets.current.has(id) && !conns.current.get(id))
          connect(id, agentId, undefined, false, true).ready.catch(() => {})
        return
      }
      const conn = conns.current.get(id)
      const live =
        conn?.probeIds &&
        conn.ws?.readyState === WebSocket.OPEN &&
        (!conn.conversationId || conn.conversationId === conversationId)
      if (!live) {
        connect(id, agentId, conversationId, false, true).ready.catch(() => {})
        return
      }
      if (probeTimers.current.has(id)) return
      const wait = (lastProbeAt.current.get(id) ?? 0) + ATTACH_REPROBE_MS - Date.now()
      if (wait <= 0) return probeAttach(id)
      probeTimers.current.set(
        id,
        window.setTimeout(() => {
          probeTimers.current.delete(id)
          probeAttach(id)
        }, wait)
      )
    },
    [connect, probeAttach]
  )

  const value = useMemo<PlaygroundData>(
    () => ({
      getPgInput,
      setPgInput,
      subscribePgDraft,
      getPgImage,
      setPgImage,
      getPgFiles,
      setPgFiles,
      getPgWorktree,
      pgSetWorktree,
      isPgBusy,
      isPgTurnUnstreamed,
      openPlayground,
      pgAddAgent,
      pgRemoveAgent,
      pgDiscard,
      pgSend,
      pgNotice,
      pgSendThread,
      isPgThreadBusy,
      getPgThreadSteps,
      getPgThreadQueue,
      getPgTurnThread,
      getPgRelayFeatures,
      pgAttach,
      markSessionTarget,
      getPgQueue,
      pgCancelQueued,
      pgStageRuntime: stageRuntimeChange,
      pgSetModel,
      pgSetEffort,
      pgSetPermissionPreset,
      pgSetFast,
      pgAnswerElicitation,
      pgAppRpc,
      pgTranscribe,
      pgCloseApp,
      pgAnswerFill,
      pgOpenFill,
      pgCancel,
      pgNewSession,
      getPgSession,
      getPgSuggestion,
      pgSessionList,
      getLiveSteps,
      getBusyLaneAgentIds,
      reconcileLiveSteps
    }),
    [
      getPgInput,
      setPgInput,
      subscribePgDraft,
      getPgImage,
      setPgImage,
      getPgFiles,
      setPgFiles,
      getPgWorktree,
      pgSetWorktree,
      isPgBusy,
      isPgTurnUnstreamed,
      openPlayground,
      pgAddAgent,
      pgRemoveAgent,
      pgDiscard,
      pgSend,
      pgNotice,
      pgSendThread,
      isPgThreadBusy,
      getPgThreadSteps,
      getPgThreadQueue,
      getPgTurnThread,
      getPgRelayFeatures,
      pgAttach,
      markSessionTarget,
      getPgQueue,
      pgCancelQueued,
      pgSetModel,
      pgSetEffort,
      pgSetPermissionPreset,
      pgSetFast,
      stageRuntimeChange,
      pgAnswerElicitation,
      pgAppRpc,
      pgTranscribe,
      pgCloseApp,
      pgAnswerFill,
      pgOpenFill,
      pgCancel,
      pgNewSession,
      getPgSession,
      getPgSuggestion,
      pgSessionList,
      getLiveSteps,
      getBusyLaneAgentIds,
      reconcileLiveSteps
    ]
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function usePlayground(): PlaygroundData {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('usePlayground must be used within <PlaygroundProvider>')
  return ctx
}

/** Reactive view of one session's composer draft. Only the calling component
 *  re-renders on keystrokes — the provider context itself stays untouched. */
export function usePgDraft(id: string): string {
  const { getPgInput, subscribePgDraft } = usePlayground()
  return useSyncExternalStore(
    subscribePgDraft,
    () => getPgInput(id),
    () => ''
  )
}

/** Reactive empty/non-empty flag for one session's draft — for send-button
 *  enablement in big views: it only re-renders them when the flag flips. */
export function usePgDraftHasText(id: string): boolean {
  const { getPgInput, subscribePgDraft } = usePlayground()
  return useSyncExternalStore(
    subscribePgDraft,
    () => getPgInput(id).trim().length > 0,
    () => false
  )
}
