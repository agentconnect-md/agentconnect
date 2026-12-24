'use client'

// What waits for a member's approval while a meeting runs, at the bottom of its notes (google-meeting-service.md §8.5): an answer, a tool call, or a request of the runtime.
import { useState, type ReactNode } from 'react'
import useSWR from 'swr'
import { useNow, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { approvalCommandText } from '@/components/console/approval-placement'
import { optionDecision } from '@/components/console/ApprovalRequestsCard'
import { ApiError, decideMeetingApproval, fetchMeetingApprovals, type MeetingApprovalDto } from '@/lib/api'
import { shownArguments, visibleText } from '@/lib/meeting-approvals'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

const EVERY_MS = 3_000
const RETRY_MS = 5_000

/** The requests of one meeting while the call runs; nothing without a `meetingId`. */
export function useMeetingApprovals(meetingId: string | undefined) {
  const { activeOrg } = useOrgs()
  const read = useSWR(
    meetingId ? consoleKeys.meetingApprovals(activeOrg?.id, meetingId) : null,
    ([, orgId, , id]: readonly [string, string, string, string]) => fetchMeetingApprovals(id, orgId),
    {
      refreshInterval: EVERY_MS,
      onErrorRetry: (error, _key, _config, revalidate, { retryCount }) => {
        // Whoever may not read them is not asked again; a daemon that is away comes back.
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return
        setTimeout(() => void revalidate({ retryCount }), RETRY_MS)
      }
    }
  )
  return { ...read, meetingId, orgId: activeOrg?.id }
}

type Decision = 'approve' | 'decline'

export function MeetingApprovals({ read }: { read: ReturnType<typeof useMeetingApprovals> }) {
  const t = useTranslations('Notes.approvals')
  const { data, error, mutate, meetingId, orgId } = read
  // The request on screen stays until the reader moves on, so no button ever changes under their hand.
  const [currentId, setCurrentId] = useState<string>()
  // As last read: the agent stops listing a settled one after a minute.
  const [held, setHeld] = useState<MeetingApprovalDto>()
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ id: string; text: string } | null>(null)
  if (!data || !meetingId) return null

  const refused = error instanceof ApiError && (error.status === 403 || error.status === 404)
  const pending = data.filter((a) => a.state === 'pending')
  const row = currentId ? data.find((a) => a.id === currentId) : pending[0]
  const current = row ?? (currentId && held?.id === currentId ? held : undefined)
  if (refused || (!current && !error)) return null
  // One settled by somebody else stays with what became of it; those settled before the reader saw them are left out.
  if (current && current.id !== currentId) setCurrentId(current.id)
  if (row && row !== held) setHeld(row)
  const listed = [
    ...(current && !row ? [current] : []),
    ...data.filter((a) => a.state === 'pending' || a.id === current?.id)
  ]
  const at = current ? listed.indexOf(current) : -1

  const settle = (id: string, state: MeetingApprovalDto['state']) =>
    mutate((rows) => rows?.map((row) => (row.id === id ? { ...row, state } : row)))
  const decide = async (approval: MeetingApprovalDto, decision: Decision, optionId?: string) => {
    if (busy) return
    setBusy(optionId ?? decision)
    setFailure(null)
    try {
      const { state } = await decideMeetingApproval(
        meetingId,
        approval.id,
        { decision, ...(optionId ? { optionId } : {}) },
        orgId
      )
      void settle(approval.id, state)
    } catch (cause) {
      const status = cause instanceof ApiError ? cause.status : 0
      const state = status === 409 ? (cause as ApiError).details?.state : undefined
      // Somebody else was first, or its time ran out: the card says which.
      if (typeof state === 'string') void settle(approval.id, state as MeetingApprovalDto['state'])
      else {
        setFailure({
          id: approval.id,
          text: status === 403 ? t('editorsOnly') : status === 404 ? t('gone') : t('sendFailed')
        })
        void mutate()
      }
    } finally {
      setBusy(null)
    }
  }

  return (
    <section
      aria-label={t('title')}
      data-meeting-approvals=""
      className="flex max-h-[60dvh] flex-none flex-col gap-2 border-t border-(--border-default) bg-(--surface-card) p-3 desktop:p-4"
    >
      {error ? (
        <div
          role="status"
          data-approvals-unreachable=""
          className="flex flex-none items-center gap-2 font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
        >
          <Icon name="cloud-off" size={14} color="var(--text-tertiary)" className="flex-none" />
          {t('unreachable')}
        </div>
      ) : null}
      {current ? (
        <ApprovalCard
          key={current.id}
          approval={current}
          gone={!row && current.state === 'pending'}
          position={listed.length > 1 ? { at, total: listed.length } : null}
          onMove={(by) => setCurrentId(listed[at + by]?.id)}
          // Past a settled request comes the oldest one that waits, if any.
          onClose={() => setCurrentId(pending[0]?.id)}
          more={pending.length > 0}
          busy={busy}
          away={error !== undefined}
          failure={failure?.id === current.id ? failure.text : null}
          onDecide={(decision, optionId) => void decide(current, decision, optionId)}
        />
      ) : null}
    </section>
  )
}

function ApprovalCard({
  approval,
  gone,
  position,
  onMove,
  onClose,
  more,
  busy,
  away,
  failure,
  onDecide
}: {
  approval: MeetingApprovalDto
  /** No longer listed, and nothing says what became of it. */
  gone: boolean
  position: { at: number; total: number } | null
  onMove: (by: -1 | 1) => void
  onClose: () => void
  more: boolean
  busy: string | null
  /** The agent cannot be reached, so no decision can be sent. */
  away: boolean
  failure: string | null
  onDecide: (decision: Decision, optionId?: string) => void
}) {
  const t = useTranslations('Notes.approvals')
  const waits = approval.state === 'pending' && !gone
  const off = busy !== null || away
  return (
    <div
      data-meeting-approval={approval.id}
      data-approval-state={approval.state}
      className="flex min-h-0 flex-col rounded-lg border border-(--border-default) bg-(--surface-card) shadow-(--shadow-xs)"
    >
      <div className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 px-4 pt-3">
        {gone ? null : <StateBadge state={approval.state} />}
        {position ? (
          <span className="inline-flex items-center gap-1 font-sans text-[12px] leading-normal text-(--text-tertiary)">
            <button
              type="button"
              className="iconbtn h-6 w-6 flex-none max-desktop:h-9 max-desktop:w-9"
              aria-label={t('previous')}
              title={t('previous')}
              disabled={position.at === 0 || busy !== null}
              onClick={() => onMove(-1)}
            >
              <Icon name="chevron-left" size={14} />
            </button>
            {t('position', { n: position.at + 1, total: position.total })}
            <button
              type="button"
              className="iconbtn h-6 w-6 flex-none max-desktop:h-9 max-desktop:w-9"
              aria-label={t('next')}
              title={t('next')}
              disabled={position.at === position.total - 1 || busy !== null}
              onClick={() => onMove(1)}
            >
              <Icon name="chevron-right" size={14} />
            </button>
          </span>
        ) : null}
        {waits ? <TimeLeft until={approval.expiresAt} /> : null}
      </div>
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 py-3 font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-primary)">
        <p className="m-0 text-[13px] text-(--text-secondary)">{t(`why.${approval.kind}`)}</p>
        {approval.question ? (
          <div>
            {approval.askedBy.length ? (
              <Label>
                {approval.askedBy.map(visibleText).join(', ')}
                <span className="font-normal"> · {t('unverified')}</span>
              </Label>
            ) : null}
            <p className="m-0 whitespace-pre-wrap break-words" data-approval-question="">
              {t('quote', { text: visibleText(approval.question) })}
            </p>
          </div>
        ) : null}
        <Content approval={approval} />
      </div>
      {/* Arguments can go on below the edge, so a line shows where they are cut. */}
      <div
        className={`flex flex-none flex-wrap items-center justify-end gap-2 px-4 pb-3 ${approval.kind === 'tool' ? 'border-t border-(--border-subtle) pt-3' : ''}`}
      >
        {failure ? (
          <span role="alert" className="mr-auto font-sans text-[12px] leading-normal text-(--status-error)">
            {failure}
          </span>
        ) : null}
        {!waits ? (
          <>
            {gone ? (
              <span
                role="status"
                data-approval-gone=""
                className="mr-auto font-sans text-[12.5px] leading-normal text-(--text-secondary)"
              >
                {t('gone')}
              </span>
            ) : (
              <Outcome approval={approval} />
            )}
            <Button variant="secondary" size="sm" onClick={onClose}>
              {more ? t('next') : t('close')}
            </Button>
          </>
        ) : !approval.mayDecide ? (
          <span
            data-approval-editors-only=""
            className="mr-auto font-sans text-[12.5px] leading-normal text-(--text-secondary)"
          >
            {t('editorsOnly')}
          </span>
        ) : approval.kind === 'runtime' && approval.runtime.options?.length ? (
          // One control per option the runtime offered, in its order, as in the conversation.
          approval.runtime.options.map((option) => (
            <Button
              key={option.optionId}
              variant={option.kind === 'allow_once' ? 'primary' : 'secondary'}
              size="sm"
              disabled={off}
              onClick={() => onDecide(optionDecision(option) === 'allow' ? 'approve' : 'decline', option.optionId)}
            >
              {option.name}
            </Button>
          ))
        ) : (
          <>
            <Button variant="secondary" size="sm" disabled={off} onClick={() => onDecide('decline')}>
              {busy === 'decline' ? t('declining') : t('decline')}
            </Button>
            <Button size="sm" disabled={off} onClick={() => onDecide('approve')}>
              <Icon name="check" size={14} />
              {busy === 'approve' ? t('approving') : t('approve')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

/** What will be posted or done, in full: this is what the member approves. */
function Content({ approval }: { approval: MeetingApprovalDto }) {
  const t = useTranslations('Notes.approvals')
  if (approval.kind === 'answer')
    return (
      <div>
        <Label>{t('answer')}</Label>
        <p className="m-0 whitespace-pre-wrap break-words" data-approval-answer="">
          {visibleText(approval.answer)}
        </p>
      </div>
    )
  if (approval.kind === 'runtime')
    return (
      <div>
        <Label>{t('action')}</Label>
        <pre className={ARGUMENTS} data-approval-command="">
          {visibleText(approvalCommandText(approval.runtime.command))}
        </pre>
      </div>
    )
  const { name, server, args } = approval.tool
  const shown = shownArguments(args)
  return (
    <div data-approval-tool={name}>
      <Label>{t('action')}</Label>
      <p className="m-0 break-words font-medium">{visibleText(server ? `${server} · ${name}` : name)}</p>
      {shown.length === 0 ? (
        <p className="m-0 text-[12.5px] text-(--text-tertiary)">{t('noArguments')}</p>
      ) : (
        <dl className={ARGUMENTS}>
          {shown.map(({ name, value }) => (
            <div key={name} className="flex min-w-0 gap-2">
              {/* The name stands in a column of its own, so no value can look like another argument. */}
              {name ? <dt className="max-w-[40%] flex-none break-all text-(--text-tertiary)">{name}:</dt> : null}
              <dd className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words">
                {value || <span className="text-(--text-tertiary)">{t('empty')}</span>}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

const ARGUMENTS =
  'm-0 mt-1 flex flex-col gap-1 whitespace-pre-wrap break-words rounded-md bg-(--surface-sunken) px-3 py-2 font-mono text-[12px] leading-[1.6] text-(--text-primary)'

const Label = ({ children }: { children: ReactNode }) => (
  <div className="text-[12px] font-medium leading-normal text-(--text-tertiary)">{children}</div>
)

function StateBadge({ state }: { state: MeetingApprovalDto['state'] }) {
  const t = useTranslations('Notes.approvals')
  if (state === 'pending')
    return <span className="badge bg-(--status-paused-soft) text-(--text-primary)">{t('needed')}</span>
  return (
    <span
      className={`badge bg-(--surface-active) ${state === 'failed' ? 'text-(--status-error)' : 'text-(--text-secondary)'}`}
    >
      {t(`state.${state}`)}
    </span>
  )
}

function TimeLeft({ until }: { until: string }) {
  const t = useTranslations('Notes.approvals')
  const now = useNow({ updateInterval: 5_000 })
  const minutes = Math.floor((Date.parse(until) - now.getTime()) / 60_000)
  return (
    <span className="ml-auto font-sans text-[12px] leading-normal text-(--text-tertiary)" data-approval-time-left="">
      {minutes >= 1 ? t('minutesLeft', { minutes }) : t('lastMinute')}
    </span>
  )
}

function Outcome({ approval }: { approval: MeetingApprovalDto }) {
  const t = useTranslations('Notes.approvals')
  const { state, kind, error } = approval
  if (state === 'pending') return null
  const name = approval.decidedBy ?? t('someone')
  // The runtime runs its own command, so its request is never done or failed.
  const text =
    state === 'done' || state === 'failed'
      ? t(`outcome.${state}.${kind === 'answer' ? 'answer' : 'tool'}`, { name })
      : t(`outcome.${state}.${kind}`, { name })
  return (
    <span
      role="status"
      data-approval-outcome={state}
      className="mr-auto min-w-0 flex-1 break-words font-sans text-[12.5px] leading-normal text-(--text-secondary)"
    >
      {text}
      {state === 'failed' && error ? ` ${visibleText(error)}` : null}
    </span>
  )
}
