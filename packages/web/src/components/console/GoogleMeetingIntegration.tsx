'use client'

// An agent's Google Meeting integration (google-meeting-service.md §14): the notice, how its bot joins, quick join, its recent meetings and removal.
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import { usePlayground } from '@/components/console/PlaygroundProvider'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { PlatformMark } from '@/components/marks'
import { Field } from '@/components/ui/Field'
import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import { Button, Icon } from '@/components/ui'
import { DropdownMenu, MenuItem, MenuSeparator } from '@/components/ui/DropdownMenu'
import {
  ApiError,
  fetchAgentMeetings,
  fetchSessionMeeting,
  leaveSessionMeeting,
  putAgentMeetingIntegration,
  removeAgentMeetingIntegration,
  type AgentMeeting,
  type AgentMeetingIntegrationDto,
  type MeetingJoinMode
} from '@/lib/api'
import type { MeetingStatusItem } from '@agentconnect.md/protocol'
import { meetUrl, parseMeetCode } from '@agentconnect.md/protocol/meetings'
import { agentLabel, type Agent } from '@/lib/data'
import { GOOGLE_MEETING } from '@/lib/meeting-integration'
import { meetingLink } from '@/lib/meetings'
import { useOrgs } from '@/lib/org-context'

/** What adding Google Meeting means, confirmed once when it is added to an agent. */
export function MeetingNotice() {
  const t = useTranslations('Integrations.googleMeeting.notice')
  return (
    <ul className="m-0 flex list-disc flex-col gap-[6px] pl-[18px]" data-meeting-notice>
      <li>{t('join')}</li>
      <li>{t('kept')}</li>
      <li>{t('readers')}</li>
      <li>{t('off')}</li>
      <li>{t('terms')}</li>
    </ul>
  )
}

const JOIN_MODES: readonly MeetingJoinMode[] = ['account', 'anonymous']

/** The join-mode cards; the user's own Google account is shown as coming later and cannot be picked. */
export function JoinModeChoice({
  value,
  disabled,
  onChange
}: {
  value: MeetingJoinMode
  disabled?: boolean
  onChange: (mode: MeetingJoinMode) => void
}) {
  const t = useTranslations('Integrations.googleMeeting.joinMode')
  const copy = {
    account: { title: t('account.title'), description: t('account.description') },
    anonymous: { title: t('anonymous.title'), description: t('anonymous.description') }
  }
  const option = (key: MeetingJoinMode, selectable: boolean) => {
    const on = selectable && value === key
    return (
      <RadioItem
        key={key}
        value={key}
        disabled={!selectable}
        onClick={selectable ? () => onChange(key) : undefined}
        className={`flex w-full items-start gap-[11px] rounded-md border py-[11px] pl-[13px] pr-[13px] text-left ${
          on ? 'border-(--border-strong) bg-(--surface-hover)' : 'border-(--border-default) bg-(--surface-card)'
        } ${selectable ? 'cursor-pointer' : 'cursor-default opacity-55'}`}
      >
        <span
          className={`mt-[2px] h-[14px] w-[14px] flex-none rounded-full bg-(--surface-card) ${
            on ? 'border-4 border-(--brand)' : 'border-[1.5px] border-(--border-strong)'
          }`}
        />
        <span className="min-w-0 flex-1">
          <span className="block font-sans text-[13px] font-semibold leading-normal">{copy[key].title}</span>
          <span className="mt-[2px] block font-sans text-[12px] font-normal leading-[1.45] text-(--text-tertiary)">
            {copy[key].description}
          </span>
        </span>
      </RadioItem>
    )
  }
  return (
    <RadioGroup value={value} className="flex flex-col gap-2" aria-label={t('label')}>
      {JOIN_MODES.map((mode) => option(mode, !disabled))}
    </RadioGroup>
  )
}

/** The Add integration dialog's Google Meeting pane: the notice to confirm and how the bot joins. */
export function GoogleMeetingAddPane({
  state,
  joinMode,
  accepted,
  onJoinMode,
  onAccepted
}: {
  state: 'checking' | 'failed' | 'absent' | 'added'
  joinMode: MeetingJoinMode
  accepted: boolean
  onJoinMode: (mode: MeetingJoinMode) => void
  onAccepted: (accepted: boolean) => void
}) {
  const t = useTranslations('Integrations.googleMeeting')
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
      <div>
        <div className="fldlbl mb-2">{t('joinMode.label')}</div>
        <JoinModeChoice value={joinMode} onChange={onJoinMode} />
      </div>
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

/** The Google Meeting card on an agent's Integrations tab: join mode, quick join, and removal. */
export function AgentGoogleMeetingCard({
  agent,
  integration,
  mobile,
  divided = false,
  onChanged
}: {
  agent: Agent
  integration: NonNullable<AgentMeetingIntegrationDto['integration']>
  mobile: boolean
  /** Mobile only: a rule above, when other integrations precede it. */
  divided?: boolean
  onChanged: (next: AgentMeetingIntegrationDto) => void
}) {
  const t = useTranslations('Integrations.googleMeeting')
  const canEdit = agent.canEdit === true
  const [saving, setSaving] = useState<MeetingJoinMode | null>(null)
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = agentLabel(agent)

  const pick = async (joinMode: MeetingJoinMode) => {
    if (joinMode === integration.joinMode || saving) return
    setSaving(joinMode)
    setError(null)
    try {
      onChanged(await putAgentMeetingIntegration(agent.id, { joinMode }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(null)
    }
  }
  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      await removeAgentMeetingIntegration(agent.id)
      setRemoving(false)
      onChanged({ integration: null })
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
      <div
        className={`flex flex-col gap-4 border-t border-(--border-subtle) ${mobile ? 'px-4 py-3' : 'px-[14px] py-3'}`}
      >
        <div>
          <div className="fldlbl mb-2">{t('joinMode.label')}</div>
          <JoinModeChoice
            value={saving ?? integration.joinMode}
            disabled={!canEdit || saving !== null}
            onChange={(mode) => void pick(mode)}
          />
          {!canEdit && (
            <p className="m-0 mt-2 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
              {t('readOnly')}
            </p>
          )}
        </div>
        <QuickJoin agent={agent} name={name} />
        {error && !removing && (
          <div role="alert" className="font-sans text-[12.5px] leading-[1.5] text-(--status-error)">
            {error}
          </div>
        )}
      </div>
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
        </ConfirmationDialog>
      )}
    </div>
  )
}

// The agent's meetings, read quickly while one is joining or a quick join waits for its meeting, else slowly.
const JOIN_POLL_MS = 2_000
const LIVE_POLL_MS = 10_000
const IDLE_POLL_MS = 30_000
// The agent gets a few minutes to ask for the meeting at all.
const ASK_WAIT_MS = 3 * 60_000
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

/** The agent's recent meetings the viewer may see, kept current; null until the first answer. */
function useAgentMeetings(agentId: string, watching: boolean, nudge = 0): AgentMeeting[] | null {
  const [meetings, setMeetings] = useState<AgentMeeting[] | null>(null)
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let last: AgentMeeting[] = []
    const tick = async () => {
      try {
        last = (await fetchAgentMeetings(agentId)).meetings
        if (stopped) return
        setMeetings(last)
      } catch {
        // A missed read keeps the last answer; the next one catches up.
      }
      if (stopped) return
      const now = Date.now()
      const delay =
        watching || last.some((m) => moving(meetingPhase(m)))
          ? JOIN_POLL_MS
          : last.some((m) => m.state === 'in_call' || notesDue(m, now))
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
  return meetings
}

/** One session's newest meeting, read while `enabled`, e.g. once a quick join's meeting has dropped out of the list. */
function useSessionMeeting(sessionId: string | undefined, enabled: boolean): MeetingStatusItem | null {
  const [meeting, setMeeting] = useState<MeetingStatusItem | null>(null)
  useEffect(() => {
    if (!sessionId || !enabled) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let last: MeetingStatusItem | null = null
    const tick = async () => {
      try {
        last = (await fetchSessionMeeting(sessionId)).meeting
        if (stopped) return
        setMeeting(last)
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
  return meeting
}

/** A row's or the status line's words for where a meeting's bot is, with the reason when it ended or failed. */
function usePhaseText(): (meeting: Pick<AgentMeeting, 'state' | 'attempt' | 'step' | 'reason'>) => string {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  return (meeting) => {
    const phase = meetingPhase(meeting)
    const reason = meeting.reason ? t(`reason.${meeting.reason}`) : ''
    if (phase === 'failed') return t('phase.failed', { reason: reason || t('reason.unknown') })
    return phase === 'ended' && reason ? t('phase.endedBecause', { reason }) : t(`phase.${phase}`)
  }
}

/** A Meet link pasted here starts a new conversation with the agent, as the person who pasted it, asking it to join; below, its recent meetings. */
function QuickJoin({ agent, name }: { agent: Agent; name: string }) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  const { orgPath } = useOrgs()
  const { openPlayground, pgSend, pgSessionList } = usePlayground()
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [started, setStarted] = useState<string | null>(null)
  const [quiet, setQuiet] = useState(false)
  // The playground's local `pg_` id resolves only in this tab, so the link and the match use the durable id once it exists.
  const realSessionId = started ? pgSessionList.find((s) => s.id === started)?.realSessionId : undefined
  const startedHref = realSessionId ?? started
  // Meetings whose End call went out, shown as leaving until the list reports them over.
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set())
  const [nudge, setNudge] = useState(0)
  const meetings = useAgentMeetings(agent.id, (started !== null && !quiet) || leaving.size > 0, nudge)
  useEffect(() => {
    if (!meetings || leaving.size === 0) return
    const still = new Set(meetings.filter((m) => leaving.has(m.meetingId) && live(m)).map((m) => m.meetingId))
    if (still.size !== leaving.size) setLeaving(still)
  }, [meetings, leaving])
  const [ending, setEnding] = useState<AgentMeeting | null>(null)
  const [endBusy, setEndBusy] = useState(false)
  const [endError, setEndError] = useState<string | null>(null)
  const endCall = async (meeting: AgentMeeting) => {
    setEndBusy(true)
    setEndError(null)
    try {
      await leaveSessionMeeting(meeting.sessionId, meeting.meetingId)
      setLeaving((prev) => new Set(prev).add(meeting.meetingId))
      setEnding(null)
    } catch (err) {
      // Over already: the next read shows how it ended.
      if (err instanceof ApiError && err.status === 409) setEnding(null)
      else setEndError(t('recent.endFailed'))
    } finally {
      setEndBusy(false)
      setNudge((n) => n + 1)
    }
  }
  const listed = realSessionId ? meetings?.find((m) => m.sessionId === realSessionId) : undefined
  // Newer meetings can push it out of the list; then its own session's read keeps the status going.
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    if (listed) setSeen(true)
  }, [listed])
  const own = useSessionMeeting(realSessionId, seen && !listed)
  const asked = listed ?? (seen ? (own ?? undefined) : undefined)
  const phaseText = usePhaseText()

  // The agent's few minutes count from the local send, so a session the daemon never makes still frees the form.
  useEffect(() => {
    if (!started) return
    const timer = setTimeout(() => setQuiet(true), ASK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [started])

  const phase = started ? (asked ? meetingPhase(asked) : quiet ? 'quiet' : 'asking') : null
  const busy = phase !== null && phase !== 'quiet' && phase !== 'ended' && phase !== 'failed'

  const join = () => {
    if (busy) return
    const link = meetingLink(value)
    if (!link) return setInvalid(true)
    const sessionId = openPlayground(agent)
    if (!pgSend(sessionId, agent.id, t('prompt', { link }))) return
    setQuiet(false)
    setSeen(false)
    setStarted(sessionId)
    setValue('')
  }

  return (
    <div className="flex flex-col gap-4">
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          join()
        }}
      >
        <Field label={t('label')} hint={t('hint', { name })} error={invalid ? t('invalid') : undefined}>
          {(control) => (
            <div className="flex flex-col gap-2 desktop:flex-row desktop:items-center">
              <input
                {...control}
                className="inp min-w-0 flex-1 placeholder:text-(--text-tertiary)"
                type="text"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={value}
                placeholder="https://meet.google.com/abc-defg-hij"
                onChange={(event) => {
                  setValue(event.target.value)
                  setInvalid(false)
                }}
              />
              <Button type="submit" className="flex-none" disabled={busy} data-quick-join>
                <Icon name="video" size={15} />
                {t('submit')}
              </Button>
            </div>
          )}
        </Field>
        {/* While its meeting is not in the list below, the ask, or the meeting's own read, is the status. */}
        {phase !== null && !listed && (
          <p
            className={`m-0 flex items-center gap-[6px] font-sans text-[12.5px] font-normal leading-[1.5] ${
              phase === 'failed' ? 'text-(--status-error)' : 'text-(--text-secondary)'
            }`}
            role="status"
            data-quick-join-status={phase}
          >
            {(phase === 'asking' || (phase !== 'quiet' && moving(phase))) && (
              <Icon name="loader-circle" size={13} className="flex-none animate-spin" />
            )}
            <span className="min-w-0">
              {asked ? phaseText(asked) : t(`status.${phase as 'asking' | 'quiet'}`, { name })}{' '}
              <Link className="lnk" href={orgPath(`/sessions/${startedHref}`)}>
                {t('open')}
              </Link>
            </span>
          </p>
        )}
      </form>
      {meetings && meetings.length > 0 && (
        <div className="flex flex-col gap-2" data-recent-meetings>
          <div className="fldlbl">{t('recent.label')}</div>
          <ul className="m-0 flex list-none flex-col divide-y divide-(--border-subtle) rounded-md border border-(--border-subtle) p-0">
            {meetings.map((meeting) => (
              <RecentMeeting
                key={meeting.meetingId}
                meeting={meeting}
                leaving={leaving.has(meeting.meetingId) && live(meeting)}
                onEndCall={() => {
                  setEndError(null)
                  setEnding(meeting)
                }}
              />
            ))}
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

/** One recent meeting: Meet's name for it or its code, where its bot is now and who sent it, and a menu of what the viewer can do with it. */
function RecentMeeting({
  meeting,
  leaving,
  onEndCall
}: {
  meeting: AgentMeeting
  leaving: boolean
  onEndCall: () => void
}) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  const format = useFormatter()
  const { orgPath } = useOrgs()
  const phase = meetingPhase(meeting)
  const phaseText = usePhaseText()
  const state = leaving ? t('recent.leaving') : phaseText(meeting)
  const when = format.dateTime(new Date(meeting.createdAt), { dateStyle: 'medium', timeStyle: 'short' })
  const line = [state, meeting.invitedBy ? t('recent.invitedBy', { name: meeting.invitedBy }) : null, when]
    .filter(Boolean)
    .join(' · ')
  const notes = meeting.notesArtifactId
  const code = meeting.code ? parseMeetCode(meeting.code) : null
  const actions = t('recent.actions')
  return (
    <li className="flex items-center gap-3 px-3 py-[10px]" data-recent-meeting={leaving ? 'leaving' : phase}>
      {leaving || moving(phase) ? (
        <Icon name="loader-circle" size={15} className="flex-none animate-spin text-(--text-secondary)" />
      ) : phase === 'in_call' ? (
        <Icon name="circle-check" size={15} className="flex-none text-(--status-online)" />
      ) : phase === 'failed' ? (
        <Icon name="circle-exclamation-point" size={15} className="flex-none text-(--status-error)" />
      ) : (
        <Icon name="video" size={15} className="flex-none text-(--text-tertiary)" />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
        {meeting.title ? (
          <span className="truncate font-sans text-[13px] font-medium leading-normal" title={meeting.title}>
            {meeting.title}
          </span>
        ) : (
          <span className="truncate font-mono text-[12.5px] font-medium leading-normal">{meeting.code}</span>
        )}
        <span
          className={`truncate font-sans text-[12px] font-normal leading-normal ${
            phase === 'failed' ? 'text-(--status-error)' : 'text-(--text-secondary)'
          }`}
          title={line}
        >
          {line}
        </span>
      </div>
      <DropdownMenu
        ariaLabel={actions}
        trigger={
          <button className="iconbtn flex-none" title={actions} aria-label={actions} data-recent-meeting-menu>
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
        <MenuItem asChild>
          <Link href={orgPath(`/sessions/${meeting.sessionId}`)} className="dmi no-underline">
            <Icon name="message-square" size={15} color="var(--text-tertiary)" />
            {t('recent.open')}
          </Link>
        </MenuItem>
        {code && (
          <MenuItem asChild>
            <a className="dmi no-underline" href={meetUrl(code)} target="_blank" rel="noopener noreferrer">
              <Icon name="external-link" size={15} color="var(--text-tertiary)" />
              {t('recent.meet')}
            </a>
          </MenuItem>
        )}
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
