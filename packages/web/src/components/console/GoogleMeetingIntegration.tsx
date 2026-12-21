'use client'

// An agent's Google Meeting integration (google-meeting-service.md §14): the notice, how its bot joins, quick join and removal.
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { usePlayground } from '@/components/console/PlaygroundProvider'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { PlatformMark } from '@/components/marks'
import { Field } from '@/components/ui/Field'
import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import { Button, Icon } from '@/components/ui'
import type { MeetingSessionStatus } from '@agentconnect.md/protocol'
import {
  fetchSessionMeeting,
  putAgentMeetingIntegration,
  removeAgentMeetingIntegration,
  type AgentMeetingIntegrationDto,
  type MeetingJoinMode
} from '@/lib/api'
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

/** A Meet link pasted here starts a new conversation with the agent, as the person who pasted it, asking it to join. */
// The bot's join, polled while it moves; once admitted only slowly, and the agent gets a few minutes to ask at all.
const JOIN_POLL_MS = 2_000
const IN_CALL_POLL_MS = 10_000
const ASK_WAIT_MS = 3 * 60_000
const JOINING_STEPS = new Set(['assigned', 'signing_in', 'joining'])

type QuickJoinPhase =
  'asking' | 'quiet' | 'assigned' | 'signing_in' | 'joining' | 'waiting' | 'in_call' | 'rejoining' | 'ended' | 'failed'

/** Where the bot is now: before admission the attempt's step, after it the meeting's state. */
export function quickJoinPhase(meeting: SessionMeeting | null, quiet: boolean): QuickJoinPhase {
  if (!meeting) return quiet ? 'quiet' : 'asking'
  if (meeting.state === 'joining')
    return meeting.attempt && JOINING_STEPS.has(meeting.attempt) ? (meeting.attempt as QuickJoinPhase) : 'joining'
  return meeting.state
}

type SessionMeeting = NonNullable<MeetingSessionStatus['meeting']>

function QuickJoin({ agent, name }: { agent: Agent; name: string }) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  const { orgPath } = useOrgs()
  const { openPlayground, pgSend, pgSessionList } = usePlayground()
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [started, setStarted] = useState<string | null>(null)
  const [meeting, setMeeting] = useState<SessionMeeting | null>(null)
  const [quiet, setQuiet] = useState(false)
  // The playground's local `pg_` id resolves only in this tab, so the link and the status read use the durable id once it exists.
  const realSessionId = started ? pgSessionList.find((s) => s.id === started)?.realSessionId : undefined
  const startedHref = realSessionId ?? started

  // The agent's few minutes count from the local send, so a session the daemon never makes still frees the form.
  useEffect(() => {
    if (!started) return
    const timer = setTimeout(() => setQuiet(true), ASK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [started])

  useEffect(() => {
    if (!realSessionId) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const since = Date.now()
    let last: SessionMeeting | null = null
    const tick = async () => {
      try {
        last = (await fetchSessionMeeting(realSessionId)).meeting
        if (stopped) return
        setMeeting(last)
      } catch {
        // A missed read keeps the last answer; the next one catches up.
      }
      if (stopped) return
      if (last?.state === 'ended' || last?.state === 'failed') return
      if (!last && Date.now() - since > ASK_WAIT_MS) return
      timer = setTimeout(tick, last?.state === 'in_call' ? IN_CALL_POLL_MS : JOIN_POLL_MS)
    }
    void tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [realSessionId])

  const phase = started ? quickJoinPhase(meeting, quiet) : null
  const busy = phase !== null && phase !== 'quiet' && phase !== 'ended' && phase !== 'failed'

  const join = () => {
    if (busy) return
    const link = meetingLink(value)
    if (!link) return setInvalid(true)
    const sessionId = openPlayground(agent)
    if (!pgSend(sessionId, agent.id, t('prompt', { link }))) return
    setMeeting(null)
    setQuiet(false)
    setStarted(sessionId)
    setValue('')
  }

  const reason = meeting?.reason ? t(`reason.${meeting.reason}`) : ''
  const status =
    phase === 'failed'
      ? t('status.failed', { name, reason: reason || t('reason.unknown') })
      : phase === 'ended'
        ? reason
          ? t('status.endedBecause', { reason })
          : t('status.ended')
        : phase && t(`status.${phase}`, { name })
  const moving = busy && phase !== 'in_call'

  return (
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
      {started && (
        <p
          className={`m-0 flex items-center gap-[6px] font-sans text-[12.5px] font-normal leading-[1.5] ${
            phase === 'failed' ? 'text-(--status-error)' : 'text-(--text-secondary)'
          }`}
          role="status"
          data-quick-join-status={phase}
        >
          {moving && <Icon name="loader-circle" size={13} className="flex-none animate-spin" />}
          {phase === 'in_call' && <Icon name="circle-check" size={13} className="flex-none text-(--status-online)" />}
          {phase === 'failed' && <Icon name="circle-exclamation-point" size={13} className="flex-none" />}
          <span className="min-w-0">
            {status}{' '}
            <Link className="lnk" href={orgPath(`/sessions/${startedHref}`)}>
              {t('open')}
            </Link>
          </span>
        </p>
      )}
    </form>
  )
}
