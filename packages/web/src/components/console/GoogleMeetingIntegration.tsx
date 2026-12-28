'use client'

// An agent's Google Meeting integration (google-meeting-service.md §14): the notice, the Join a meeting dialog, its recent meetings and removal.
import { Fragment, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { useFormatter, useTranslations } from 'next-intl'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import {
  MeetingWhenFields,
  UnsentMeeting,
  UpcomingMeetings,
  useMeetingSchedules,
  useViewerZone
} from '@/components/console/MeetingSchedule'
import { PlatformMark } from '@/components/marks'
import { Field } from '@/components/ui/Field'
import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import { Segmented } from '@/components/ui/Segmented'
import { Button, Icon } from '@/components/ui'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '@/components/ui/Dialog'
import { DropdownMenu, MenuItem, MenuSeparator } from '@/components/ui/DropdownMenu'
import {
  ApiError,
  createMeetingSchedule,
  fetchAgentMeetings,
  fetchSessionMeeting,
  joinAgentMeeting,
  leaveSessionMeeting,
  removeAgentMeetingIntegration,
  setSessionMeetingSwitch,
  updateMeetingSchedule,
  type AgentMeeting,
  type AgentMeetingIntegrationDto,
  type AgentMeetingsDto,
  type MeetingJoinInput,
  type MeetingJoinMode,
  type MeetingScheduleDto,
  type MeetingSwitch,
  type UnsentMeetingDto
} from '@/lib/api'
import type { MeetingHost, MeetingRecord, MeetingStatusItem } from '@agentconnect.md/protocol'
import { meetUrl, parseMeetCode } from '@agentconnect.md/protocol/meetings'
import { parseOrgRefusal } from '@agentconnect.md/protocol/org-refusal'
import { billingPathWithReturn } from '@/lib/billing-return'
import { useConsoleData } from '@/lib/data-context'
import { agentLabel, isPoolPlacementKind, type Agent } from '@/lib/data'
import { GOOGLE_MEETING } from '@/lib/meeting-integration'
import { startOf, suggestedStart, type MeetingWhen } from '@/lib/meeting-schedule'
import { meetingLink, meetingName } from '@/lib/meetings'
import { useOrgs } from '@/lib/org-context'
import { useCopy } from '@/lib/use-copy'

/** What adding Google Meeting means, confirmed once when it is added to an agent. */
export function MeetingNotice() {
  const t = useTranslations('Integrations.googleMeeting.notice')
  return (
    <ul className="m-0 flex list-disc flex-col gap-[6px] pl-[18px]" data-meeting-notice>
      <li>{t('join')}</li>
      <li>{t('heard')}</li>
      <li>{t('screens')}</li>
      <li>{t('kept')}</li>
      <li>{t('readers')}</li>
      <li>{t('off')}</li>
      <li>{t('terms')}</li>
    </ul>
  )
}

/** One option of a radio group as a card: its name, and what picking it means. */
function ChoiceCard<T extends string>({
  value,
  on,
  disabled = false,
  title,
  description,
  onPick
}: {
  value: T
  on: boolean
  disabled?: boolean
  title: string
  description: string
  onPick: (value: T) => void
}) {
  const shown = on && !disabled
  return (
    <RadioItem
      value={value}
      disabled={disabled}
      onClick={disabled ? undefined : () => onPick(value)}
      className={`flex w-full items-start gap-[11px] rounded-md border py-[11px] pl-[13px] pr-[13px] text-left ${
        shown ? 'border-(--border-strong) bg-(--surface-hover)' : 'border-(--border-default) bg-(--surface-card)'
      } ${disabled ? 'cursor-default opacity-55' : 'cursor-pointer'}`}
    >
      <span
        className={`mt-[2px] h-[14px] w-[14px] flex-none rounded-full bg-(--surface-card) ${
          shown ? 'border-4 border-(--brand)' : 'border-[1.5px] border-(--border-strong)'
        }`}
      />
      <span className="min-w-0 flex-1">
        <span className="block font-sans text-[13px] font-semibold leading-normal">{title}</span>
        <span className="mt-[2px] block font-sans text-[12px] font-normal leading-[1.45] text-(--text-tertiary)">
          {description}
        </span>
      </span>
    </RadioItem>
  )
}

/** Why Google Meeting is off here: the organization's plan leaves it out, with the way to change it. */
function MeetingNotIncluded({ kept, onLeave }: { kept?: boolean; onLeave?: () => void }) {
  const t = useTranslations('Integrations.googleMeeting')
  const { orgPath } = useOrgs()
  return (
    <div className="flex flex-col gap-3" data-meeting-not-included>
      <p role="status" className="m-0 font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary)">
        {kept ? t('notIncludedKept') : t('notIncluded')}
      </p>
      <div className="flex justify-end">
        <Link className="dsbtn dsbtn-secondary no-underline" href={orgPath('/billing')} onClick={onLeave}>
          {t('changePlan')}
        </Link>
      </div>
    </div>
  )
}

/** The Add integration dialog's Google Meeting pane: the notice to confirm. */
export function GoogleMeetingAddPane({
  state,
  accepted,
  onAccepted,
  onLeave
}: {
  state: 'checking' | 'failed' | 'absent' | 'added' | 'notIncluded'
  accepted: boolean
  onAccepted: (accepted: boolean) => void
  /** Closes the dialog when its link leads away. */
  onLeave?: () => void
}) {
  const t = useTranslations('Integrations.googleMeeting')
  if (state === 'notIncluded')
    return (
      <div className="mb-4">
        <MeetingNotIncluded onLeave={onLeave} />
      </div>
    )
  if (state !== 'absent')
    return (
      <div className="mb-4 flex items-start gap-[10px] rounded-[9px] border border-(--border-subtle) bg-(--surface-app) p-[14px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary)">
        <Icon
          name={state === 'checking' ? 'loader' : 'info'}
          size={15}
          className={state === 'checking' ? 'mt-[1px] flex-none animate-spin' : 'mt-[1px] flex-none'}
        />
        <span role={state === 'failed' ? 'alert' : undefined}>
          {state === 'checking' ? t('checking') : state === 'failed' ? t('checkFailed') : t('alreadyAdded')}
        </span>
      </div>
    )
  return (
    <div className="mb-4 flex flex-col gap-4" data-google-meeting-add>
      <div className="rounded-[9px] border border-(--border-subtle) bg-(--surface-app) p-[14px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
        <div className="mb-2 font-semibold text-(--text-primary)">{t('notice.title')}</div>
        <MeetingNotice />
        <label className="mt-3 flex cursor-pointer items-start gap-2.5">
          <input
            type="checkbox"
            className="mt-[3px] flex-none"
            checked={accepted}
            onChange={(e) => onAccepted(e.target.checked)}
          />
          <span className="font-medium text-(--text-primary)">{t('notice.confirm')}</span>
        </label>
      </div>
    </div>
  )
}

/** The Google Meeting card on an agent's Integrations tab: Join, recent meetings and removal. */
export function AgentGoogleMeetingCard({
  agent,
  included = true,
  mobile,
  divided = false,
  onChanged
}: {
  agent: Agent
  /** False when the organization's plan leaves meetings out: nothing new joins, and what is there stays. */
  included?: boolean
  mobile: boolean
  /** Mobile only: a rule above, when other integrations precede it. */
  divided?: boolean
  onChanged: (next: AgentMeetingIntegrationDto) => void
}) {
  const t = useTranslations('Integrations.googleMeeting')
  const canEdit = agent.canEdit === true
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = agentLabel(agent)
  const joins = useJoins(agent)
  const outOfCredits = joins.read?.outOfCredits === true
  const { upcoming, refresh: refreshSchedules } = useMeetingSchedules(agent.id, joins.refresh)
  // The dialog, for a new meeting or for a scheduled one that is changed.
  const [joining, setJoining] = useState<{ schedule?: MeetingScheduleDto } | null>(null)

  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      await removeAgentMeetingIntegration(agent.id)
      setRemoving(false)
      onChanged({ integration: null, included })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const header = (
    <div className={`flex items-center gap-3 ${mobile ? 'px-4 py-3' : 'px-[14px] py-3'}`}>
      <span
        className={`flex flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken) ${mobile ? 'h-9 w-9' : 'h-[34px] w-[34px]'}`}
      >
        <PlatformMark platform={GOOGLE_MEETING} fillPct={60} />
      </span>
      <span
        className={`min-w-0 flex-1 font-sans font-semibold leading-normal ${mobile ? 'text-[14px]' : 'text-[13.5px]'}`}
      >
        {t('title')}
      </span>
      {included && (
        <Button size="sm" className="flex-none" disabled={outOfCredits} onClick={() => setJoining({})} data-quick-join>
          <Icon name="video" size={14} />
          {t('quickJoin.submit')}
        </Button>
      )}
      {canEdit && (
        <button
          className={mobile ? 'iconbtn h-7 w-7 flex-none' : 'iconbtn'}
          title={t('remove')}
          aria-label={t('remove')}
          onClick={() => setRemoving(true)}
        >
          <Icon name="unplug" size={mobile ? 14 : 15} />
        </button>
      )}
    </div>
  )

  return (
    <div
      className={
        mobile
          ? divided
            ? 'border-t border-(--border-subtle)'
            : undefined
          : 'overflow-hidden rounded-[9px] border border-(--border-subtle)'
      }
      data-google-meeting-card
    >
      {header}
      <div className={`flex flex-col gap-4 pb-3 empty:hidden ${mobile ? 'px-4' : 'px-[14px]'}`}>
        {!included && <MeetingNotIncluded kept />}
        {included && outOfCredits && <OutOfCredits />}
        {upcoming && (
          <UpcomingMeetings
            agentId={agent.id}
            name={name}
            upcoming={upcoming}
            onEdit={(schedule) => setJoining({ schedule })}
            onChanged={refreshSchedules}
          />
        )}
        <Meetings joins={joins} name={name} />
      </div>
      {joining && (
        <JoinMeetingDialog
          agent={agent}
          name={name}
          transcribeOnly={joins.read?.transcribeOnly === true}
          lookups={joins.read?.lookups === true}
          hosts={joins.read?.hosted === true}
          screens={joins.read?.screens === true}
          schedule={joining.schedule}
          onAnswered={joins.answered}
          onScheduled={refreshSchedules}
          onClose={() => setJoining(null)}
        />
      )}
      {removing && (
        <ConfirmationDialog
          title={t('removeTitle', { name })}
          confirmLabel={t('removeConfirm')}
          busy={busy}
          busyLabel={t('removing')}
          error={error}
          destructive
          onConfirm={() => void remove()}
          onClose={() => {
            if (busy) return
            setRemoving(false)
            setError(null)
          }}
        >
          {t('removeBody', { name })}
          {upcoming &&
            upcoming.schedules.length > 0 &&
            ` ${t('removeSchedules', { count: upcoming.schedules.length })}`}
        </ConfirmationDialog>
      )}
    </div>
  )
}

// The agent's meetings, read quickly while one is joining or was just sent for, else slowly.
const JOIN_POLL_MS = 2_000
const LIVE_POLL_MS = 10_000
const IDLE_POLL_MS = 30_000
// The agent opens a console join's conversation within this long of its first event, unless its daemon is away.
const OPENING_MS = 30_000
// An ended meeting's notes are looked for this long after it ended.
const NOTES_WAIT_MS = 30 * 60_000

export type MeetingPhase =
  | 'allocating'
  | 'browser'
  | 'signing_in'
  | 'opening'
  | 'prejoin'
  | 'waiting'
  | 'in_call'
  | 'rejoining'
  | 'ended'
  | 'failed'

/** Where a meeting's bot is now: before admission its attempt's state and step, after it the meeting's state. */
export function meetingPhase(meeting: Pick<AgentMeeting, 'state' | 'attempt' | 'step'>): MeetingPhase {
  if (meeting.state !== 'joining') return meeting.state
  if (meeting.attempt === 'assigned') return 'allocating'
  if (meeting.step === 'browser') return 'browser'
  if (meeting.attempt === 'signing_in') return 'signing_in'
  if (meeting.attempt === 'waiting') return 'waiting'
  return meeting.step === 'prejoin' ? 'prejoin' : 'opening'
}

const moving = (phase: MeetingPhase) => phase !== 'in_call' && phase !== 'ended' && phase !== 'failed'
const live = (meeting: AgentMeeting) => meeting.state !== 'ended' && meeting.state !== 'failed'
const notesDue = (meeting: AgentMeeting, now: number) =>
  meeting.state === 'ended' &&
  !!meeting.admittedAt &&
  !meeting.notesArtifactId &&
  now - Date.parse(meeting.endedAt ?? meeting.createdAt) < NOTES_WAIT_MS

// Since the event that opens a console join's conversation: the bot got in, or the meeting is over.
const sinceOpening = (meeting: AgentMeeting, now: number) =>
  now - Date.parse(meeting.admittedAt ?? meeting.endedAt ?? meeting.createdAt)

/** The agent's recent meetings the viewer may see and what a join can do now, kept current; null until the first answer. */
function useAgentMeetings(agentId: string, watching: boolean, nudge = 0): AgentMeetingsDto | null {
  const [read, setRead] = useState<AgentMeetingsDto | null>(null)
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let last: AgentMeeting[] = []
    let unsent: readonly UnsentMeetingDto[] = []
    const tick = async () => {
      try {
        const answer = await fetchAgentMeetings(agentId)
        last = answer.meetings
        unsent = answer.unsent ?? []
        if (stopped) return
        setRead(answer)
      } catch {
        // A missed read keeps the last answer; the next one catches up.
      }
      if (stopped) return
      const now = Date.now()
      const delay =
        watching ||
        unsent.some((run) => run.state === 'sending') ||
        last.some((m) => moving(meetingPhase(m)) || (m.sessionPending && sinceOpening(m, now) < OPENING_MS))
          ? JOIN_POLL_MS
          : last.some((m) => m.state === 'in_call' || m.sessionPending || notesDue(m, now))
            ? LIVE_POLL_MS
            : IDLE_POLL_MS
      timer = setTimeout(tick, delay)
    }
    void tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [agentId, watching, nudge])
  return read
}

/** One session's newest meeting, read while `enabled`, e.g. once a quick join's meeting has dropped out of the list. */
function useSessionMeeting(sessionId: string | undefined, enabled: boolean): MeetingStatusItem | null {
  const [read, setRead] = useState<{ sessionId: string; meeting: MeetingStatusItem | null } | null>(null)
  useEffect(() => {
    if (!sessionId || !enabled) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let last: MeetingStatusItem | null = null
    const tick = async () => {
      try {
        last = (await fetchSessionMeeting(sessionId)).meeting
        if (stopped) return
        setRead({ sessionId, meeting: last })
      } catch {
        // A missed read keeps the last answer; the next one catches up.
      }
      if (stopped || last?.state === 'ended' || last?.state === 'failed') return
      timer = setTimeout(tick, last?.state === 'in_call' ? LIVE_POLL_MS : JOIN_POLL_MS)
    }
    void tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [sessionId, enabled])
  return read && read.sessionId === sessionId ? read.meeting : null
}

/** A row's or the status line's words for where a meeting's bot is, with the reason when it ended or failed. */
function usePhaseText(): (meeting: Pick<AgentMeeting, 'state' | 'attempt' | 'step' | 'reason' | 'tries'>) => string {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  return (meeting) => {
    const phase = meetingPhase(meeting)
    const reason = meeting.reason ? t(`reason.${meeting.reason}`) : ''
    // A join the service tried again says which try it is on, and a failed one how many it made.
    const tries = meeting.tries && meeting.tries > 1 ? meeting.tries : undefined
    if (phase === 'failed') {
      const text = t('phase.failed', { reason: reason || t('reason.unknown') })
      const failed = tries ? t('phase.afterTries', { text, tries }) : text
      return meeting.reason === 'waiting_timeout'
        ? t('phase.failedHint', { text: failed, hint: t('phase.nobodyLetIn') })
        : failed
    }
    // "Ended" alone already says that the meeting ended.
    const because = phase === 'ended' && meeting.reason !== 'meeting_ended' && reason
    const text = because ? t('phase.endedBecause', { reason }) : t(`phase.${phase}`)
    return tries && moving(phase) ? t('phase.retrying', { tries, phase: text }) : text
  }
}

const REFUSALS = {
  MEETING_LINK_INVALID: 'invalidLink',
  MEETING_INTEGRATION_MISSING: 'notEnabled',
  MEETING_ALREADY_JOINED: 'alreadyJoined',
  MEETING_BUSY: 'busy',
  MEETING_NO_ACCOUNT: 'noAccount',
  AGENT_PAUSED: 'paused',
  NO_DAEMON: 'noDaemon',
  FEATURE_NOT_INCLUDED: 'notIncluded',
  MEETING_TRANSCRIBE_ONLY_UNAVAILABLE: 'transcribeOnly',
  MEETING_SCREENS_UNAVAILABLE: 'screens'
} as const

type JoinRefusal = (typeof REFUSALS)[keyof typeof REFUSALS] | JoinRefusalOther | ScheduleRefusal
/** Why a join at a later time was not saved, beside the reasons a join has. */
type ScheduleRefusal = 'past' | 'full' | 'passed' | 'gone' | 'unavailable' | 'unsaved'
type JoinRefusalOther =
  | 'outdated'
  | 'cloudOutdated'
  | 'noCredits'
  | 'suspended'
  | 'notFound'
  | 'unanswered'
  | 'unansweredNoAudio'
  | 'recordsAudio'
  | 'recordsNoScreens'

/** Why a join was not started, as the card words it; anything unread may still have sent the bot. */
export function joinRefusalOf(cause: unknown, onCloud: boolean): JoinRefusal {
  if (!(cause instanceof ApiError)) return 'unanswered'
  if (cause.code === 'DAEMON_FEATURE_MISSING') return onCloud ? 'cloudOutdated' : 'outdated'
  if (cause.code === 'ORG_SUSPENDED') {
    const known = parseOrgRefusal(cause.message)?.known
    return known === 'out_of_credits' || known === 'never_funded' ? 'noCredits' : 'suspended'
  }
  const named = cause.code ? REFUSALS[cause.code as keyof typeof REFUSALS] : undefined
  // A 404 without a code is a server from before this join, or an agent that is gone.
  return named ?? (cause.status === 404 ? 'notFound' : 'unanswered')
}

/** Why a join at a later time was not saved; `editing` when it was a change of a scheduled one. */
export function scheduleRefusalOf(cause: unknown, editing: boolean): JoinRefusal {
  if (!(cause instanceof ApiError)) return 'unsaved'
  switch (cause.code) {
    case 'MEETING_TIME_PAST':
      return 'past'
    case 'MEETING_SCHEDULES_FULL':
      return 'full'
    case 'MEETING_OCCURRENCE_PASSED':
      return 'passed'
    case 'MEETING_LINK_INVALID':
    case 'MEETING_INTEGRATION_MISSING':
    case 'FEATURE_NOT_INCLUDED':
      return REFUSALS[cause.code]
  }
  // Otherwise a new one meets a 404 at a server from before scheduled joins.
  return cause.status === 404 ? (editing ? 'gone' : 'unavailable') : 'unsaved'
}

/** The agent's meetings and the last join sent from here, as the card shows them. */
function useJoins(agent: Agent) {
  const [sent, setSent] = useState<{ sessionId: string; state: AgentMeeting['state'] } | null>(null)
  // Meetings whose End call went out, shown as leaving until the list reports them over.
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set())
  const [nudge, setNudge] = useState(0)
  const read = useAgentMeetings(agent.id, leaving.size > 0, nudge)
  const meetings = read?.meetings
  useEffect(() => {
    if (!meetings || leaving.size === 0) return
    const still = new Set(meetings.filter((m) => leaving.has(m.meetingId) && live(m)).map((m) => m.meetingId))
    if (still.size !== leaving.size) setLeaving(still)
  }, [meetings, leaving])
  const listed = sent ? meetings?.find((m) => m.sessionId === sent.sessionId) : undefined
  // Newer meetings can push it out of the list; then its own session's read keeps the status going.
  const [seen, setSeen] = useState<'pending' | 'open' | null>(null)
  useEffect(() => {
    if (listed) setSeen(listed.sessionPending ? 'pending' : 'open')
  }, [listed])
  const own = useSessionMeeting(sent?.sessionId, seen !== null && !listed)
  const asked = sent ? (own ?? { state: sent.state }) : undefined
  // Read again after every answer: a join that went unanswered may still be on its way.
  const refresh = () => setNudge((n) => n + 1)
  const answered = (joined?: { sessionId: string; state: AgentMeeting['state'] }) => {
    if (joined) {
      setSeen(null)
      setSent(joined)
    }
    refresh()
  }
  const left = (meetingId: string) => setLeaving((prev) => new Set(prev).add(meetingId))
  // While its meeting is not in the list, what the join answered, or the meeting's own read, is the status.
  return { read, leaving, left, refresh, answered, own: asked && !listed ? { ...asked, sent: sent!, seen } : null }
}

/** Nobody can join while the organization is out of credits: why, and the way to add them for whoever may. */
function OutOfCredits() {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  const tg = useTranslations('Billing.gate')
  const { myRole, orgPath } = useOrgs()
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const { copied, copy } = useCopy()
  const billing = orgPath('/billing')
  const owner = myRole === 'owner'
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2" data-meeting-out-of-credits>
      <span className="min-w-0 flex-1 basis-[220px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
        {t('refused.noCredits')} {owner ? null : t('askOwner')}
      </span>
      {owner ? (
        <Link
          className="dsbtn sm dsbtn-secondary flex-none no-underline"
          href={billingPathWithReturn(billing, search ? `${pathname}?${search}` : pathname)}
        >
          {tg('addCredits')}
        </Link>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          className="flex-none"
          onClick={() => void copy(new URL(billing, window.location.origin).toString())}
        >
          <Icon name={copied ? 'check' : 'copy'} size={14} />
          {copied ? tg('copied') : tg('copyBillingLink')}
        </Button>
      )}
    </div>
  )
}

/** Sends the agent's notetaker to a Google Meet now or at a later time, or changes a scheduled join; what was entered stays until it is sent. */
function JoinMeetingDialog({
  agent,
  name,
  transcribeOnly,
  lookups,
  hosts,
  screens,
  schedule,
  onAnswered,
  onScheduled,
  onClose
}: {
  agent: Agent
  name: string
  transcribeOnly: boolean
  lookups: boolean
  /** The agent's meetings have one session, which goes by who hosts (§8.5); it has no lookups to allow. */
  hosts: boolean
  screens: boolean
  /** The scheduled join to change; absent for a new meeting. */
  schedule?: MeetingScheduleDto
  onAnswered: (joined?: { sessionId: string; state: AgentMeeting['state'] }) => void
  /** Reads the scheduled joins again after a change, and answers them. */
  onScheduled: () => Promise<MeetingScheduleDto[] | null>
  onClose: () => void
}) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  const tc = useTranslations('Common.actions')
  const { orgSetIds } = useConsoleData()
  const zone = useViewerZone()
  const [editing, setEditing] = useState(schedule)
  const [value, setValue] = useState(schedule ? meetUrl(schedule.code) : '')
  const [record, setRecord] = useState<MeetingRecord>(schedule?.record ?? 'audio')
  const [joinMode, setJoinMode] = useState<MeetingJoinMode>(schedule?.joinMode ?? 'account')
  const [allowLookups, setAllowLookups] = useState(schedule?.allowLookups === true)
  const [hosted, setHosted] = useState<MeetingHost>(schedule?.hosted ?? 'ours')
  // Null while the notetaker is to go now; a scheduled join keeps the zone it was made in.
  const [when, setWhen] = useState<MeetingWhen | null>(schedule ? whenOf(schedule) : null)
  const [refused, setRefused] = useState<JoinRefusal | null>(null)
  const [sending, setSending] = useState(false)
  // Taken before the render that disables the button, so a double click sends one bot.
  const inFlight = useRef(false)
  const keep = {
    audio: { title: t('keep.audio.title'), description: t('keep.audio.description') },
    screen: { title: t('keep.screen.title'), description: t('keep.screen.description') },
    none: { title: t('keep.none.title'), description: t('keep.none.description') }
  }
  // Who hosts a scheduled meeting stays with it while the agent is away and cannot say that it goes by it.
  const asksHost = hosts || editing?.hosted !== undefined
  // A choice already made stays shown when the agent goes away, so the refusal has something to point at.
  const offered: Record<MeetingRecord, boolean> = { audio: true, screen: screens, none: transcribeOnly }
  const options = (['audio', 'screen', 'none'] as const).filter((option) => offered[option] || record === option)

  const untouched = (at: MeetingWhen) => at.date === editing?.date && at.time === editing.time

  /** Saves the scheduled join; one whose occurrence started meanwhile is shown as it is now. */
  const save = async (ask: MeetingJoinInput, at: MeetingWhen) => {
    try {
      if (editing) await updateMeetingSchedule(agent.id, editing.id, { ...ask, ...at, nextAt: editing.nextAt })
      else await createMeetingSchedule(agent.id, { ...ask, ...at })
      void onScheduled()
      onClose()
    } catch (cause) {
      const answered = scheduleRefusalOf(cause, editing !== undefined)
      const read = await onScheduled()
      const current = read?.find((row) => row.id === editing?.id)
      // A start nobody touched is past because the schedule moved on during the edit.
      const movedOn = answered === 'past' && read && untouched(at) && current?.nextAt !== editing?.nextAt
      const why = movedOn ? 'passed' : answered
      const now = why === 'passed' ? current : undefined
      if (now) {
        setEditing(now)
        setValue(meetUrl(now.code))
        setRecord(now.record)
        setJoinMode(now.joinMode)
        setAllowLookups(now.allowLookups === true)
        setHosted(now.hosted ?? 'ours')
        setWhen(whenOf(now))
      }
      setRefused(why === 'passed' && read && !now ? 'gone' : why)
    }
  }

  const join = async () => {
    if (inFlight.current) return
    const url = meetingLink(value)
    if (!url) return setRefused('invalidLink')
    if (when && (startOf(when) ?? 0) <= Date.now() && !untouched(when)) return setRefused('past')
    inFlight.current = true
    setSending(true)
    setRefused(null)
    const ask = {
      url,
      record,
      ...(joinMode === 'anonymous' ? { joinMode } : {}),
      ...(asksHost ? { hosted } : allowLookups ? { allowLookups } : {})
    }
    try {
      if (when) return await save(ask, when)
      const joined = await joinAgentMeeting(agent.id, ask)
      onAnswered({ sessionId: joined.sessionId, state: joined.state })
      if (record === 'none' && joined.record !== 'none') setRefused('recordsAudio')
      else if (record === 'screen' && joined.record !== 'screen') setRefused('recordsNoScreens')
      else onClose()
    } catch (cause) {
      const why = joinRefusalOf(cause, isPoolPlacementKind(agent.placementKind, agent.setId, orgSetIds))
      setRefused(why === 'unanswered' && record === 'none' ? 'unansweredNoAudio' : why)
      onAnswered()
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  return (
    <Dialog onClose={onClose} busy={sending} data-join-meeting="">
      <form
        className="contents"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          void join()
        }}
      >
        <DialogHeader
          leading={
            <span className="flex h-[34px] w-[34px] flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken)">
              <PlatformMark platform={GOOGLE_MEETING} fillPct={60} />
            </span>
          }
          subtitle={<span className="whitespace-normal">{t(when ? 'later.subtitle' : 'subtitle', { name })}</span>}
        >
          {t(editing ? 'later.editTitle' : 'title')}
        </DialogHeader>
        <DialogBody>
          <div className="flex flex-col gap-4">
            <Field label={t('link')} error={refused === 'invalidLink' ? t('refused.invalidLink') : undefined}>
              {(control) => (
                <input
                  {...control}
                  className="inp placeholder:text-(--text-tertiary)"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  value={value}
                  placeholder="https://meet.google.com/abc-defg-hij"
                  onChange={(event) => {
                    setValue(event.target.value)
                    setRefused(null)
                  }}
                />
              )}
            </Field>
            <div className="flex flex-col gap-[10px]">
              {!editing && (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-[6px]">
                  <span className="fldlbl">{t('later.when')}</span>
                  <Segmented
                    ariaLabel={t('later.when')}
                    size="sm"
                    value={when ? 'later' : 'now'}
                    disabled={sending}
                    onChange={(next) => {
                      setWhen(
                        next === 'later'
                          ? { timezone: zone, ...suggestedStart(Date.now(), zone), repeat: 'none' }
                          : null
                      )
                      setRefused(null)
                    }}
                    options={[
                      { value: 'now', label: t('later.now') },
                      { value: 'later', label: t('later.later') }
                    ]}
                  />
                </div>
              )}
              {when && (
                <MeetingWhenFields
                  when={when}
                  past={refused === 'past'}
                  disabled={sending}
                  onChange={(next) => {
                    setWhen(next)
                    setRefused(null)
                  }}
                />
              )}
            </div>
            <Field label={t('keep.label')} hint={t('keep.hint')}>
              <RadioGroup value={record} className="flex flex-col gap-2" aria-label={t('keep.label')}>
                {options.map((option) => (
                  <ChoiceCard
                    key={option}
                    value={option}
                    on={record === option}
                    disabled={sending}
                    onPick={(next) => {
                      setRecord(next)
                      setRefused(null)
                    }}
                    {...keep[option]}
                  />
                ))}
              </RadioGroup>
            </Field>
            <div className="flex flex-col gap-[6px]" data-join-as={joinMode}>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-[6px]">
                <span className="fldlbl">{t('joinAs.label')}</span>
                <Segmented
                  ariaLabel={t('joinAs.label')}
                  size="sm"
                  value={joinMode}
                  disabled={sending}
                  onChange={(next) => {
                    setJoinMode(next)
                    setRefused(null)
                  }}
                  options={[
                    { value: 'account', label: t('joinAs.account') },
                    { value: 'anonymous', label: t('joinAs.anonymous') }
                  ]}
                />
              </div>
              {joinMode === 'anonymous' && (
                <p className="m-0 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                  {t('joinAs.anonymousHint')}
                </p>
              )}
            </div>
            {asksHost && (
              <div className="flex flex-col gap-[6px]" data-hosted-by={hosted}>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-[6px]">
                  <span className="fldlbl">{t('hostedBy.label')}</span>
                  <Segmented
                    ariaLabel={t('hostedBy.label')}
                    size="sm"
                    value={hosted}
                    disabled={sending}
                    onChange={setHosted}
                    options={[
                      { value: 'ours', label: t('hostedBy.ours') },
                      { value: 'other', label: t('hostedBy.other') }
                    ]}
                  />
                </div>
                <p className="m-0 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                  {t(`hostedBy.${hosted}Hint`)}
                </p>
              </div>
            )}
            {!asksHost && (lookups || allowLookups) && (
              <label className="flex cursor-pointer items-start gap-[10px]">
                <input
                  type="checkbox"
                  className="mt-[2px] flex-none accent-(--brand)"
                  checked={allowLookups}
                  disabled={sending}
                  onChange={(event) => setAllowLookups(event.target.checked)}
                  data-allow-lookups
                />
                <span className="min-w-0">
                  <span className="block font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
                    {t('lookups.title')}
                  </span>
                  <span className="mt-[2px] block font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                    {t('lookups.description')}
                  </span>
                </span>
              </label>
            )}
            <p className="m-0 font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)">
              {asksHost ? t('notesPageHint') : t('notesHint')}
            </p>
            {refused === 'noCredits' ? (
              <OutOfCredits />
            ) : refused && refused !== 'invalidLink' && refused !== 'past' ? (
              <div
                role="alert"
                className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--status-error)"
                data-join-refused={refused}
              >
                {t(`refused.${refused}`, { name })}
              </div>
            ) : null}
          </div>
        </DialogBody>
        <DialogFooter>
          <div className="flex-1" />
          <Button type="button" variant="secondary" disabled={sending} onClick={onClose}>
            {tc('cancel')}
          </Button>
          <Button type="submit" disabled={sending || refused === 'gone'}>
            <Icon
              name={sending ? 'loader-circle' : editing ? 'check' : when ? 'calendar-clock' : 'video'}
              size={15}
              className={sending ? 'animate-spin' : undefined}
            />
            {editing
              ? sending
                ? t('later.saving')
                : tc('save')
              : when
                ? sending
                  ? t('later.scheduling')
                  : t('later.schedule')
                : sending
                  ? t('sending')
                  : t('submit')}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  )
}

const whenOf = ({ timezone, date, time, repeat }: MeetingScheduleDto): MeetingWhen => ({ timezone, date, time, repeat })

// As many as the Control Plane lists.
const RECENT_MAX = 5

/** The recent meetings and the occurrences that were not sent, newest first. */
function recentRows(
  meetings: readonly AgentMeeting[],
  unsent: readonly UnsentMeetingDto[]
): ({ meeting: AgentMeeting; run?: undefined } | { run: UnsentMeetingDto; meeting?: undefined })[] {
  if (unsent.length === 0) return meetings.map((meeting) => ({ meeting }))
  return [
    ...meetings.map((meeting) => ({ at: Date.parse(meeting.createdAt), row: { meeting } })),
    ...unsent.map((run) => ({ at: Date.parse(run.startsAt), row: { run } }))
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, RECENT_MAX)
    .map(({ row }) => row)
}

/** The status of a join sent from here until the list has it, and the agent's recent meetings. */
function Meetings({ joins, name }: { joins: ReturnType<typeof useJoins>; name: string }) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  const { orgPath } = useOrgs()
  const { read, leaving, own } = joins
  const rows = recentRows(read?.meetings ?? [], read?.unsent ?? [])
  const [ending, setEnding] = useState<AgentMeeting | null>(null)
  const [endBusy, setEndBusy] = useState(false)
  const [endError, setEndError] = useState<string | null>(null)
  const endCall = async (meeting: AgentMeeting) => {
    setEndBusy(true)
    setEndError(null)
    try {
      await leaveSessionMeeting(meeting.sessionId, meeting.meetingId)
      joins.left(meeting.meetingId)
      setEnding(null)
    } catch (err) {
      // Over already: the next read shows how it ended.
      if (err instanceof ApiError && err.status === 409) setEnding(null)
      else setEndError(t('recent.endFailed'))
    } finally {
      setEndBusy(false)
      joins.refresh()
    }
  }
  // The meeting one of whose switches is being used, and the last one that did not turn.
  const [turning, setTurning] = useState<({ meetingId: string; done?: boolean } & Turning) | null>(null)
  const [unturned, setUnturned] = useState<{ meetingId: string; why: 'refused' | 'failed' } | null>(null)
  // A switch that turned stays on its way until the list read after it is here, so the row never shows its old state again.
  useEffect(() => setTurning((now) => (now?.done ? null : now)), [read])
  const turn = async ({ sessionId, meetingId }: AgentMeeting, what: MeetingSwitch, on: boolean) => {
    setTurning({ meetingId, what, on })
    setUnturned(null)
    let done = false
    try {
      done = (await setSessionMeetingSwitch(sessionId, meetingId, what, on)).on === on
      if (!done) setUnturned({ meetingId, why: 'refused' })
    } catch (err) {
      // Out of the call by now: the next read shows where the bot is.
      if (!(err instanceof ApiError && err.status === 409)) setUnturned({ meetingId, why: 'failed' })
    } finally {
      setTurning(done ? { meetingId, what, on, done } : null)
      joins.refresh()
    }
  }
  const phaseText = usePhaseText()
  const phase = own ? meetingPhase(own) : null
  if (!own && rows.length === 0 && !ending) return null

  return (
    <div className="flex flex-col gap-4">
      {own && phase && (
        <p
          className={`m-0 flex items-center gap-[6px] font-sans text-[12.5px] font-normal leading-[1.5] ${
            phase === 'failed' ? 'text-(--status-error)' : 'text-(--text-secondary)'
          }`}
          role="status"
          data-quick-join-status={phase}
        >
          {moving(phase) && <Icon name="loader-circle" size={13} className="flex-none animate-spin" />}
          <span className="min-w-0">
            {phaseText(own)}{' '}
            {own.seen === 'open' && (
              <Link className="lnk" href={orgPath(`/sessions/${own.sent.sessionId}`)}>
                {t('open')}
              </Link>
            )}
          </span>
        </p>
      )}
      {rows.length > 0 && (
        <div className="flex flex-col gap-1" data-recent-meetings>
          <div className="fldlbl">{t('recent.label')}</div>
          <ul className="m-0 flex list-none flex-col p-0">
            {rows.map(({ meeting, run }) =>
              run ? (
                <UnsentMeeting key={run.id} run={run} />
              ) : (
                <RecentMeeting
                  key={meeting.meetingId}
                  meeting={meeting}
                  agentName={name}
                  leaving={leaving.has(meeting.meetingId) && live(meeting)}
                  turning={turning?.meetingId === meeting.meetingId ? turning : undefined}
                  unturned={unturned?.meetingId === meeting.meetingId ? unturned.why : undefined}
                  onTurn={turning ? undefined : (what, on) => void turn(meeting, what, on)}
                  onEndCall={() => {
                    setEndError(null)
                    setEnding(meeting)
                  }}
                />
              )
            )}
          </ul>
        </div>
      )}
      {ending && (
        <ConfirmationDialog
          title={t('recent.endTitle', { name })}
          confirmLabel={t('recent.endConfirm')}
          busy={endBusy}
          busyLabel={t('recent.ending')}
          error={endError}
          destructive
          onConfirm={() => void endCall(ending)}
          onClose={() => {
            if (endBusy) return
            setEnding(null)
            setEndError(null)
          }}
        >
          {t('recent.endBody', { name })}
        </ConfirmationDialog>
      )}
    </div>
  )
}

/** A switch of a meeting on its way to a new position. */
interface Turning {
  what: MeetingSwitch
  on: boolean
}

/** A switch's icon while it is off, and while it is on. */
const SWITCH_ICONS = { audio: ['mic', 'mic-off'], screen: ['monitor', 'monitor-off'] } as const

/** What a row says is recorded, by which of audio and shared screens are. */
const recorded = (audio: boolean, screen: boolean) => (audio ? (screen ? 'both' : 'audio') : screen ? 'screen' : 'none')

/** One recent meeting: its notes' title or its code, linking to the notes once they exist, when, where its bot is now and who sent it, and a menu of what the viewer can do with it. */
function RecentMeeting({
  meeting,
  agentName,
  leaving,
  turning,
  unturned,
  onTurn,
  onEndCall
}: {
  meeting: AgentMeeting
  agentName: string
  leaving: boolean
  /** The switch that is being used, and why the last one did not turn. */
  turning?: Turning
  unturned?: 'refused' | 'failed'
  onTurn?: (what: MeetingSwitch, on: boolean) => void
  onEndCall: () => void
}) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  const format = useFormatter()
  const { orgPath } = useOrgs()
  const phase = meetingPhase(meeting)
  const phaseText = usePhaseText()
  const state = leaving ? t('recent.leaving') : phaseText(meeting)
  const inCall = phase === 'in_call' && !leaving
  // A service without the switch for audio records it as the join asked.
  const isOn = { audio: meeting.audioOn ?? meeting.record !== 'none', screen: meeting.screenOn === true }
  const switches = (['audio', 'screen'] as const).filter((what) => meeting[`${what}On`] !== undefined)
  const created = new Date(meeting.createdAt)
  const when = format.dateTime(created, {
    ...(created.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
  const parts: { text: string; bad?: boolean; issue?: string }[] = [{ text: state, bad: phase === 'failed' }]
  if (turning) parts.push({ text: t(`recent.recording.${turning.what}.${turning.on ? 'starting' : 'stopping'}`) })
  else if (inCall) parts.push({ text: t(`recent.recording.now.${recorded(isOn.audio, isOn.screen)}`) })
  if (meeting.transcriptIssue)
    parts.push({ text: t(`recent.transcript.${meeting.transcriptIssue}`), bad: true, issue: meeting.transcriptIssue })
  // Before the call, what it is to start with; after it, what came of it.
  const keptAudio = meeting.audioKept ?? meeting.record !== 'none'
  if (meeting.admittedAt ? !live(meeting) && !keptAudio && !meeting.screensKept : !inCall && meeting.record === 'none')
    parts.push({ text: t('keep.none.title') })
  if (meeting.invitedBy) parts.push({ text: t('recent.invitedBy', { name: meeting.invitedBy }) })
  const notes = meeting.notesArtifactId
  const code = meeting.code ? parseMeetCode(meeting.code) : null
  const title = meetingName(meeting, t('recent.unnamed'))
  // Where there is no room for both, the code stays whole, since it tells unnamed meetings apart.
  const name = meeting.title ? (
    <span className="min-w-0 truncate">{meeting.title}</span>
  ) : (
    <>
      <span className="min-w-0 truncate">{t('recent.unnamed')}</span>
      {meeting.code && <span className="flex-none whitespace-pre"> {meeting.code}</span>}
    </>
  )
  const actions = t('recent.actions')
  // The bot got in or is done, and the agent still has not opened the conversation: its daemon is away.
  const unopened = !!meeting.sessionPending && !moving(phase) && sinceOpening(meeting, Date.now()) >= OPENING_MS
  return (
    <li className="flex items-start gap-3 py-2" data-recent-meeting={leaving ? 'leaving' : phase}>
      <span className="flex h-5 w-9 flex-none items-center justify-center desktop:w-[34px]">
        {leaving || moving(phase) ? (
          <Icon name="loader-circle" size={15} className="animate-spin text-(--text-secondary)" />
        ) : phase === 'in_call' ? (
          <Icon name="circle-check" size={15} className="text-(--status-online)" />
        ) : phase === 'failed' ? (
          <Icon name="circle-exclamation-point" size={15} className="text-(--status-error)" />
        ) : (
          <Icon name="video" size={15} className="text-(--text-tertiary)" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <div className="flex items-baseline gap-3">
          <span
            className="flex min-w-0 flex-1 font-sans text-[13px] font-medium leading-normal"
            title={title}
            data-recent-name
          >
            {notes ? (
              <Link className="lnk min-w-0 gap-0" href={orgPath(`/notes/${notes}`)}>
                {name}
              </Link>
            ) : (
              name
            )}
          </span>
          <time
            className="flex-none font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)"
            dateTime={meeting.createdAt}
            title={format.dateTime(created, { dateStyle: 'medium', timeStyle: 'short' })}
          >
            {when}
          </time>
        </div>
        <span className="font-sans text-[12px] font-normal leading-normal text-(--text-secondary)" data-recent-status>
          {parts.map((part, i) => (
            <Fragment key={i}>
              {i > 0 && ' · '}
              <span className={part.bad ? 'text-(--status-error)' : undefined} data-transcript-issue={part.issue}>
                {part.text}
              </span>
            </Fragment>
          ))}
        </span>
        {inCall && unturned && (
          <span role="alert" className="font-sans text-[12px] font-normal leading-normal text-(--status-error)">
            {t(`recent.recording.${unturned}`)}
          </span>
        )}
        {unopened && (
          <span
            className="font-sans text-[12px] font-normal leading-normal text-(--text-secondary)"
            data-session-unopened
          >
            {t('recent.unopened', { name: agentName })}
          </span>
        )}
      </div>
      <DropdownMenu
        ariaLabel={actions}
        trigger={
          <button
            className="iconbtn -my-1 flex-none border-transparent bg-transparent"
            title={actions}
            aria-label={actions}
            data-recent-meeting-menu
          >
            <Icon name="ellipsis" size={16} />
          </button>
        }
      >
        {notes && (
          <MenuItem asChild>
            <Link href={orgPath(`/notes/${notes}`)} className="dmi no-underline">
              <Icon name="file-text" size={15} color="var(--text-tertiary)" />
              {t('recent.notes')}
            </Link>
          </MenuItem>
        )}
        {!meeting.sessionPending && (
          <MenuItem asChild>
            <Link href={orgPath(`/sessions/${meeting.sessionId}`)} className="dmi no-underline">
              <Icon name="message-square" size={15} color="var(--text-tertiary)" />
              {t('recent.open')}
            </Link>
          </MenuItem>
        )}
        {code && (
          <MenuItem asChild>
            <a className="dmi no-underline" href={meetUrl(code)} target="_blank" rel="noopener noreferrer">
              <Icon name="external-link" size={15} color="var(--text-tertiary)" />
              {t('recent.meet')}
            </a>
          </MenuItem>
        )}
        {meeting.canLeave &&
          inCall &&
          switches.map((what) => (
            <MenuItem key={what} disabled={!onTurn} onSelect={() => onTurn?.(what, !isOn[what])}>
              <Icon name={SWITCH_ICONS[what][isOn[what] ? 1 : 0]} size={15} color="var(--text-tertiary)" />
              {t(`recent.recording.${what}.${isOn[what] ? 'stop' : 'start'}`)}
            </MenuItem>
          ))}
        {meeting.canLeave && !leaving && (
          <>
            <MenuSeparator />
            <MenuItem danger onSelect={onEndCall}>
              <Icon name="phone-off" size={15} />
              {t('recent.end')}
            </MenuItem>
          </>
        )}
      </DropdownMenu>
    </li>
  )
}
