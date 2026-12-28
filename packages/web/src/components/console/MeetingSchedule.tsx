'use client'

// Google Meeting joins at a later time (google-meeting-service.md §14.1): the dialog's fields, the card's Upcoming list, and occurrences that were not sent.
import { useCallback, useEffect, useRef, useState } from 'react'
import { useFormatter, useLocale, useTimeZone, useTranslations } from 'next-intl'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { Icon } from '@/components/ui'
import { DropdownMenu, MenuItem, MenuSeparator } from '@/components/ui/DropdownMenu'
import { Field } from '@/components/ui/Field'
import {
  ApiError,
  deleteMeetingSchedule,
  fetchMeetingSchedules,
  skipMeetingOccurrence,
  type InvitedMeetingDto,
  type MeetingScheduleDto,
  type MeetingSchedulesDto,
  type UnsentMeetingDto
} from '@/lib/api'
import {
  firstStartOf,
  SCHEDULE_LEAD_MS,
  wallClock,
  weekdayOf,
  zoneName,
  type MeetingWhen
} from '@/lib/meeting-schedule'
import { MEETING_REPEATS, type MeetingRepeat } from '@agentconnect.md/protocol/meeting-schedule'
import { meetUrl, parseMeetCode } from '@agentconnect.md/protocol/meetings'

const POLL_MS = 30_000
// An occurrence has left the list this long after it was due.
const OPENED_MS = 4_000

/** The viewer's zone, as every time on the page is shown in it. */
export function useViewerZone(): string {
  return useTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** An agent's scheduled joins and its invited meetings, kept current; null until they were read, and on a Control Plane that has none. */
export function useMeetingSchedules(agentId: string, onOpened: () => void) {
  const [upcoming, setUpcoming] = useState<MeetingSchedulesDto | null>(null)
  const asked = useRef(0)
  const opened = useRef(onOpened)
  useEffect(() => {
    opened.current = onOpened
  })
  const refresh = useCallback(async (): Promise<MeetingScheduleDto[] | null> => {
    const turn = ++asked.current
    try {
      const read = await fetchMeetingSchedules(agentId)
      if (turn === asked.current) setUpcoming(read)
      return read.schedules
    } catch {
      // A missed read keeps the last answer; the next one catches up.
      return null
    }
  }, [agentId])
  useEffect(() => {
    void refresh()
  }, [refresh])
  useEffect(() => {
    // Read again just after the next one is due, when it moves to the recent meetings.
    const starts = [upcoming?.schedules[0]?.nextAt, upcoming?.invited?.[0]?.startsAt].flatMap((at) =>
      at ? [Date.parse(at) - SCHEDULE_LEAD_MS + OPENED_MS - Date.now()] : []
    )
    const next = Math.min(POLL_MS + 1, ...starts.filter((ms) => ms > 0))
    const due = next <= POLL_MS
    const timer = setInterval(
      () => {
        if (due) opened.current()
        void refresh()
      },
      due ? Math.max(next, OPENED_MS) : POLL_MS
    )
    return () => clearInterval(timer)
  }, [upcoming, refresh])
  return { upcoming, refresh }
}

/** A repetition in words, with the weekday it falls on. */
function useRepeatText(): (repeat: MeetingRepeat, date: string) => string {
  const t = useTranslations('Integrations.googleMeeting.quickJoin.later')
  return (repeat, date) => t(`repeats.${repeat}`, { weekday: t(`weekday.${weekdayOf(date) ?? 'monday'}`) })
}

/** The date, the start and the repetition of a join at a later time, and in one sentence when the notetaker goes. */
export function MeetingWhenFields({
  when,
  past,
  disabled,
  onChange
}: {
  when: MeetingWhen
  /** The start was refused because it is over. */
  past: boolean
  disabled: boolean
  onChange: (when: MeetingWhen) => void
}) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin.later')
  const repeatText = useRepeatText()
  const format = useFormatter()
  const locale = useLocale()
  const { timezone, repeat } = when
  const first = firstStartOf(when)
  const at = first === null ? null : new Date(first)
  const thisYear =
    at && wallClock(first!, timezone).date.slice(0, 4) === wallClock(Date.now(), timezone).date.slice(0, 4)
  return (
    <div
      className="flex flex-col gap-3 rounded-md border border-(--border-subtle) bg-(--surface-app) p-[13px]"
      data-meeting-when
    >
      <div className="grid grid-cols-1 gap-3 desktop:grid-cols-2">
        <Field label={t('date')}>
          {(control) => (
            <input
              {...control}
              aria-invalid={past || undefined}
              className="inp block h-[38px] w-full"
              type="date"
              min={wallClock(Date.now(), timezone).date}
              value={when.date}
              disabled={disabled}
              onChange={(event) => onChange({ ...when, date: event.target.value })}
            />
          )}
        </Field>
        <Field label={t('time')} error={past ? t('past') : undefined}>
          {(control) => (
            <input
              {...control}
              className="inp block h-[38px] w-full"
              type="time"
              value={when.time}
              disabled={disabled}
              onChange={(event) => onChange({ ...when, time: event.target.value })}
            />
          )}
        </Field>
      </div>
      <Field label={t('repeat')}>
        {(control) => (
          <select
            {...control}
            className="inp block h-[38px] w-full"
            value={repeat}
            disabled={disabled}
            onChange={(event) => onChange({ ...when, repeat: event.target.value as MeetingRepeat })}
          >
            {MEETING_REPEATS.map((option) => (
              <option key={option} value={option}>
                {repeatText(option, when.date)}
              </option>
            ))}
          </select>
        )}
      </Field>
      {at && (
        <p
          className="m-0 font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
          data-meeting-when-text
        >
          {t(`sentence.${repeat}`, {
            date: format.dateTime(at, {
              timeZone: timezone,
              weekday: 'short',
              ...(thisYear ? {} : { year: 'numeric' }),
              month: 'short',
              day: 'numeric'
            }),
            time: format.dateTime(at, { timeZone: timezone, hour: 'numeric', minute: '2-digit' }),
            weekday: t(`weekday.${weekdayOf(when.date) ?? 'monday'}`),
            zone: zoneName(timezone, at.getTime(), locale)
          })}
        </p>
      )}
    </div>
  )
}

const ROW = 'flex items-start gap-3 py-2'
const MARK = 'flex h-5 w-9 flex-none items-center justify-center desktop:w-[34px]'
const DETAIL = 'font-sans text-[12px] font-normal leading-normal'

/** A meeting that has no notes yet by its code, which stays whole where there is no room for both. */
function MeetingCode({ code }: { code: string }) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin.recent')
  return (
    <span
      className="flex min-w-0 flex-1 font-sans text-[13px] font-medium leading-normal"
      title={`${t('unnamed')} ${code}`}
      data-meeting-name
    >
      <span className="min-w-0 truncate">{t('unnamed')}</span>
      <span className="flex-none whitespace-pre"> {code}</span>
    </span>
  )
}

/** A day and a time in the viewer's zone, with the year when it is not this one. */
function MeetingTime({ at, weekday = false }: { at: string; weekday?: boolean }) {
  const format = useFormatter()
  const date = new Date(at)
  return (
    <time
      className="flex-none font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)"
      dateTime={at}
      title={format.dateTime(date, { dateStyle: 'medium', timeStyle: 'short' })}
    >
      {format.dateTime(date, {
        ...(weekday ? { weekday: 'short' } : {}),
        ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
      })}
    </time>
  )
}

function MeetingMenu({ children }: { children: React.ReactNode }) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin.recent')
  return (
    <DropdownMenu
      ariaLabel={t('actions')}
      trigger={
        <button
          className="iconbtn -my-1 flex-none border-transparent bg-transparent"
          title={t('actions')}
          aria-label={t('actions')}
          data-meeting-menu
        >
          <Icon name="ellipsis" size={16} />
        </button>
      }
    >
      {children}
    </DropdownMenu>
  )
}

/** The meetings an agent's notetaker is to join, by next start; nothing when there are none. */
export function UpcomingMeetings({
  agentId,
  name,
  upcoming,
  onEdit,
  onChanged
}: {
  agentId: string
  name: string
  upcoming: MeetingSchedulesDto
  onEdit: (schedule: MeetingScheduleDto) => void
  onChanged: () => Promise<unknown>
}) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin.upcoming')
  const [deleting, setDeleting] = useState<MeetingScheduleDto | null>(null)
  const [busy, setBusy] = useState<'skip' | 'delete' | null>(null)
  const [error, setError] = useState<'started' | 'failed' | null>(null)

  const skip = async (schedule: MeetingScheduleDto) => {
    setBusy('skip')
    setError(null)
    try {
      await skipMeetingOccurrence(agentId, schedule.id, schedule.nextAt)
    } catch (cause) {
      setError(cause instanceof ApiError && cause.code === 'MEETING_OCCURRENCE_PASSED' ? 'started' : 'failed')
    } finally {
      await onChanged()
      setBusy(null)
    }
  }
  const remove = async (schedule: MeetingScheduleDto) => {
    setBusy('delete')
    setError(null)
    try {
      await deleteMeetingSchedule(agentId, schedule.id)
    } catch (cause) {
      // Gone already, which is what was asked for.
      if (!(cause instanceof ApiError && cause.status === 404)) {
        setError('failed')
        setBusy(null)
        return
      }
    }
    await onChanged()
    setDeleting(null)
    setBusy(null)
  }

  const { schedules, invited = [], invitedUnread } = upcoming
  if (schedules.length + invited.length === 0 && !invitedUnread && !deleting && !error) return null
  const rows = [
    ...schedules.map((schedule) => ({ at: Date.parse(schedule.nextAt), schedule })),
    ...invited.map((meeting) => ({ at: Date.parse(meeting.startsAt), meeting }))
  ].sort((a, b) => a.at - b.at)
  return (
    <div className="flex flex-col gap-1" data-upcoming-meetings>
      <div className="fldlbl">{t('label')}</div>
      <ul className="m-0 flex list-none flex-col p-0">
        {rows.map((row) => {
          if ('meeting' in row) return <InvitedMeeting key={row.meeting.id} meeting={row.meeting} />
          const { schedule } = row
          return (
            <ScheduledMeeting
              key={schedule.id}
              schedule={schedule}
              busy={busy !== null}
              onEdit={() => {
                setError(null)
                onEdit(schedule)
              }}
              onSkip={() => void skip(schedule)}
              onDelete={() => {
                setError(null)
                setDeleting(schedule)
              }}
            />
          )
        })}
      </ul>
      {invitedUnread && (
        <p className={`m-0 text-(--text-tertiary) ${DETAIL}`} data-invited-unread>
          {t('offline', { name })}
        </p>
      )}
      {error && !deleting && (
        <p role="alert" className={`m-0 text-(--status-error) ${DETAIL}`}>
          {t(error)}
        </p>
      )}
      {deleting && (
        <ConfirmationDialog
          title={t('deleteTitle')}
          confirmLabel={t('delete')}
          busy={busy === 'delete'}
          busyLabel={t('deleting')}
          error={error ? t(error) : null}
          destructive
          onConfirm={() => void remove(deleting)}
          onClose={() => {
            if (busy) return
            setDeleting(null)
            setError(null)
          }}
        >
          {t(deleting.repeat === 'none' ? 'deleteOnce' : 'deleteAll', { name, code: deleting.code })}
        </ConfirmationDialog>
      )}
    </div>
  )
}

/** One meeting from a calendar invite: its title, its next start and who invited the agent; it is changed in the calendar. */
function InvitedMeeting({ meeting }: { meeting: InvitedMeetingDto }) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin.upcoming')
  const unnamed = useTranslations('Integrations.googleMeeting.quickJoin.recent')('unnamed')
  const title = meeting.title ?? unnamed
  const parts = [
    t('fromInvite'),
    ...(meeting.repeats ? [t('repeats')] : []),
    ...(meeting.invitedBy ? [t('invitedBy', { name: meeting.invitedBy })] : [])
  ]
  return (
    <li className={ROW} data-invited-meeting={meeting.id}>
      <span className={MARK}>
        <Icon name="calendar" size={15} className="text-(--text-tertiary)" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <div className="flex items-baseline gap-x-3 max-desktop:flex-col max-desktop:gap-y-[2px]">
          <span
            className="min-w-0 flex-1 truncate font-sans text-[13px] font-medium leading-normal max-desktop:max-w-full"
            title={title}
            data-meeting-name
          >
            {title}
          </span>
          <MeetingTime at={meeting.startsAt} weekday />
        </div>
        <span className={`text-(--text-secondary) ${DETAIL}`} data-upcoming-details>
          {parts.join(' · ')}
        </span>
      </div>
    </li>
  )
}

/** One scheduled join: its code, its next start, how it repeats and who scheduled it, with a menu for whoever may change it. */
function ScheduledMeeting({
  schedule,
  busy,
  onEdit,
  onSkip,
  onDelete
}: {
  schedule: MeetingScheduleDto
  busy: boolean
  onEdit: () => void
  onSkip: () => void
  onDelete: () => void
}) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin.upcoming')
  const repeatText = useRepeatText()
  const format = useFormatter()
  const locale = useLocale()
  const viewerZone = useViewerZone()
  const { date, time, timezone, nextAt, repeat } = schedule
  const at = Date.parse(nextAt)
  const mine = wallClock(at, viewerZone)
  const start = new Date(at)
  const parts = [
    ...(repeat === 'none' ? [] : [repeatText(repeat, date)]),
    // "Every week on Tuesday" is said of the schedule's own clock, so a different one is named.
    ...(mine.date === date && mine.time === time
      ? []
      : [
          t('zoned', {
            time: format.dateTime(start, { timeZone: timezone, hour: 'numeric', minute: '2-digit' }),
            zone: zoneName(timezone, at, locale)
          })
        ]),
    ...(schedule.scheduledBy ? [t('scheduledBy', { name: schedule.scheduledBy })] : [])
  ]
  return (
    <li className={ROW} data-upcoming-meeting={schedule.id}>
      <span className={MARK}>
        <Icon name="clock" size={15} className="text-(--text-tertiary)" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <div className="flex items-baseline gap-x-3 max-desktop:flex-col max-desktop:gap-y-[2px]">
          <MeetingCode code={schedule.code} />
          <MeetingTime at={nextAt} weekday />
        </div>
        {parts.length > 0 && (
          <span className={`text-(--text-secondary) ${DETAIL}`} data-upcoming-details>
            {parts.join(' · ')}
          </span>
        )}
      </div>
      {schedule.canEdit && (
        <MeetingMenu>
          <MenuItem disabled={busy} onSelect={onEdit}>
            <Icon name="pencil" size={15} color="var(--text-tertiary)" />
            {t('edit')}
          </MenuItem>
          {repeat !== 'none' && (
            <MenuItem disabled={busy} onSelect={onSkip}>
              <Icon name="skip-forward" size={15} color="var(--text-tertiary)" />
              {t('skip', { date: format.dateTime(start, { month: 'short', day: 'numeric' }) })}
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem danger disabled={busy} onSelect={onDelete}>
            <Icon name="trash" size={15} />
            {t('delete')}
          </MenuItem>
        </MeetingMenu>
      )}
    </li>
  )
}

// The reasons that have their own words; any other one is unknown.
const UNSENT_REASONS = [
  'AGENT_PAUSED',
  'AGENT_NOT_ACCESSIBLE',
  'NO_DAEMON',
  'DAEMON_FEATURE_MISSING',
  'FEATURE_NOT_INCLUDED',
  'MEETING_ALREADY_JOINED',
  'MEETING_BUSY',
  'MEETING_NO_ACCOUNT',
  'MEETING_SCREENS_UNAVAILABLE',
  'MEETING_TRANSCRIBE_ONLY_UNAVAILABLE',
  'ORG_SUSPENDED',
  'OUT_OF_CREDITS'
] as const

/** An occurrence of a scheduled join among the recent meetings: on its way to the meeting service, or never sent and why. */
export function UnsentMeeting({ run }: { run: UnsentMeetingDto }) {
  const t = useTranslations('Integrations.googleMeeting.quickJoin')
  const reason = UNSENT_REASONS.find((known) => known === run.reason)
  const code = parseMeetCode(run.code)
  const sending = run.state === 'sending'
  return (
    <li className={ROW} data-unsent-meeting={run.state}>
      <span className={MARK}>
        <Icon
          name={sending ? 'loader-circle' : 'circle-exclamation-point'}
          size={15}
          className={sending ? 'animate-spin text-(--text-secondary)' : 'text-(--status-error)'}
        />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <div className="flex items-baseline gap-3">
          <MeetingCode code={run.code} />
          <MeetingTime at={run.startsAt} />
        </div>
        <span className={`${sending ? 'text-(--text-secondary)' : 'text-(--status-error)'} ${DETAIL}`}>
          {run.state === 'refused'
            ? t('phase.failed', { reason: reason ? t(`unsent.reason.${reason}`) : t('reason.unknown') })
            : t(`unsent.${run.state}`)}
        </span>
      </div>
      {code && (
        <MeetingMenu>
          <MenuItem asChild>
            <a className="dmi no-underline" href={meetUrl(code)} target="_blank" rel="noopener noreferrer">
              <Icon name="external-link" size={15} color="var(--text-tertiary)" />
              {t('recent.meet')}
            </a>
          </MenuItem>
        </MeetingMenu>
      )}
    </li>
  )
}
