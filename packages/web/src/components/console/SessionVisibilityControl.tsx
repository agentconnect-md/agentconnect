// No 'use client' here: this module is imported only by client components
// (SessionDetailView), so it's already in the client bundle — and keeping the
// directive off avoids Next's "props must be serializable" entry-file check on
// the onChanged callback.

// Session visibility badge, and for its owner a private/org toggle whose tightening confirms the memory caveat (session-visibility.md §4.3, §6).
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import {
  putSessionVisibility,
  type MutableSessionVisibility,
  type ScheduleAudience,
  type SessionVisibility
} from '@/lib/api'
import { useTranslations } from 'next-intl'

export function SessionVisibilityControl({
  sessionId,
  visibility,
  state,
  canChange,
  loading = false,
  externalProvider,
  externalResolution,
  feishuRegion,
  scheduleAudience,
  nativeMemory = false,
  onChanged
}: {
  sessionId: string
  /** Effective visibility; undefined (legacy/mock rows) is treated as 'org'. */
  visibility: SessionVisibility | undefined
  /** §5.1 tighten cutover state; 'pending' renders the spinner pill. */
  state?: 'pending' | 'applied' | null
  canChange: boolean
  /** The session exists locally, but its authoritative visibility row is not
   *  readable yet. Keeps the fail-closed default in place without exposing a
   *  control that would PUT against a session the server cannot resolve. */
  loading?: boolean
  externalProvider?: string | null
  externalResolution?: 'pending' | 'settled' | 'invalid' | null
  feishuRegion?: 'feishu' | 'lark' | null
  /** Who a `schedule` session's schedule shows it to. */
  scheduleAudience?: ScheduleAudience | null
  /** The owning agent persists memory inside its runtime (provider `native`),
   *  which has no per-session gate — so the copy must NOT promise that going
   *  private stops what the agent learns. See docs/product-conventions.md. */
  nativeMemory?: boolean
  /** Reflect the PUT response into the caller's caches (detail SWR + lists). */
  onChanged: (next: { visibility: SessionVisibility; state: 'pending' | 'applied' }) => void
}) {
  const t = useTranslations('Sessions.visibility')
  const effective: SessionVisibility = visibility ?? 'org'
  const change = useSessionVisibilityChange({ sessionId, effective, onChanged })
  const { busy, error, confirming } = change
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const headingId = useId()

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  const pick = (next: MutableSessionVisibility) => {
    setOpen(false)
    change.pick(next)
  }

  const scheduleLabel = scheduleAudience === 'selected' ? t('schedule') : t('owners')
  if (loading) {
    const privateSession = effective === 'private' || effective === 'editors' || effective === 'schedule'
    const label =
      effective === 'editors'
        ? t('editors')
        : effective === 'schedule'
          ? scheduleLabel
          : privateSession
            ? t('private')
            : t('everyone')
    return (
      <span
        title={t('settingUp')}
        aria-label={`${t('sessionVisibility')}: ${label} (${t('loading')})`}
        className="inline-flex h-[26px] flex-none items-center gap-[6px] font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)"
      >
        <Icon name={privateSession ? 'lock' : 'globe'} size={13} color="var(--text-tertiary)" />
        {label}
        <Spinner size={10} />
      </span>
    )
  }

  if (effective === 'external') {
    const github = externalProvider === 'github'
    const slack = externalProvider === 'slack'
    const provider = slack
      ? 'Slack'
      : github
        ? 'GitHub'
        : externalProvider === 'feishu'
          ? feishuRegion === 'lark'
            ? 'Lark'
            : feishuRegion === 'feishu'
              ? 'Feishu'
              : 'Feishu/Lark'
          : 'External'
    const title =
      externalResolution === 'settled'
        ? github
          ? t('repoAccess')
          : slack
            ? t('channelAccess')
            : t('conversationAccess')
        : t('accessUnverified', { provider })
    return (
      <span
        title={title}
        className="inline-flex h-[26px] flex-none items-center gap-[6px] font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)"
      >
        <Icon name="users" size={13} color="var(--text-tertiary)" />
        {t('externalMembers', { provider })}
        {state === 'pending' && <Spinner size={10} />}
      </span>
    )
  }

  // The agent's editors, as they stand when someone reads it; no one picks it, so it is never a choice here.
  if (effective === 'editors') {
    return (
      <span
        title={t('editorsTitle')}
        className="inline-flex h-[26px] flex-none items-center gap-[6px] font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)"
      >
        <Icon name="lock" size={13} color="var(--text-tertiary)" />
        {t('editors')}
        {state === 'pending' && <Spinner size={10} />}
      </span>
    )
  }

  // A schedule's audience, as the schedule sets it now; it changes there, never here.
  if (effective === 'schedule') {
    return (
      <span
        title={scheduleAudience === 'selected' ? t('scheduleTitle') : t('ownersTitle')}
        className="inline-flex h-[26px] flex-none items-center gap-[6px] font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)"
      >
        <Icon name="lock" size={13} color="var(--text-tertiary)" />
        {scheduleLabel}
        {state === 'pending' && <Spinner size={10} />}
      </span>
    )
  }

  if (!canChange) {
    const privateSession = effective === 'private'
    return (
      <span
        title={privateSession ? t('privateTitle') : t('everyoneTitle')}
        className="inline-flex h-[26px] flex-none items-center gap-[6px] font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)"
      >
        <Icon name={privateSession ? 'lock' : 'globe'} size={13} color="var(--text-tertiary)" />
        {privateSession ? t('private') : t('everyone')}
        {state === 'pending' && <Spinner size={10} />}
      </span>
    )
  }

  const choices: Array<{
    value: MutableSessionVisibility
    icon: string
    label: string
    description: string
  }> = [
    { value: 'org', icon: 'globe', label: t('everyone'), description: t('everyoneTitle') },
    { value: 'private', icon: 'lock', label: t('private'), description: t('privateTitle') }
  ]
  const current = choices.find((choice) => choice.value === effective) ?? choices[0]!
  const closeAndFocus = () => {
    setOpen(false)
    requestAnimationFrame(() => triggerRef.current?.focus())
  }
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
    const index = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement))
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? options.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
    options[next]?.focus()
  }

  return (
    <span className="inline-flex items-center gap-[6px]">
      {/* Positioned only on desktop: on mobile the menu anchors to the header row, or it would run off the left edge. */}
      <span
        ref={wrapRef}
        className="inline-flex flex-none desktop:relative"
        // On the wrapper, not the menu: opening by click leaves focus on the trigger, and Escape there must not reach the dialog around it.
        onKeyDown={(event) => {
          if (!open || event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          closeAndFocus()
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          title={state === 'pending' ? (nativeMemory ? t('waiting') : t('waitingWithMemory')) : current.description}
          disabled={busy}
          aria-label={`${t('sessionVisibility')}: ${current.label}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          className="inline-flex h-[26px] cursor-pointer items-center gap-[6px] rounded-sm border-0 bg-transparent p-0 font-sans text-[12.5px] font-medium leading-normal text-(--text-primary) hover:text-(--brand) focus-visible:outline-none focus-visible:shadow-(--focus-ring) disabled:cursor-default disabled:opacity-60"
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            event.preventDefault()
            setOpen(true)
          }}
        >
          <Icon name={current.icon} size={13} color="var(--text-tertiary)" />
          {current.label}
          {state === 'pending' ? (
            <Spinner size={10} />
          ) : (
            <Icon name="chevron-down" size={12} color="var(--text-tertiary)" />
          )}
        </button>
        {open && (
          <div
            id={menuId}
            role="menu"
            aria-labelledby={headingId}
            className="absolute top-[calc(100%+7px)] left-0 z-50 w-[300px] max-w-[calc(100vw-32px)] rounded-[9px] border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-lg) max-desktop:top-full max-desktop:right-4 max-desktop:left-auto"
            onKeyDown={moveFocus}
          >
            <span id={headingId} className="sr-only">
              {t('sessionVisibility')}
            </span>
            {choices.map((choice) => {
              const selected = choice.value === effective
              return (
                <button
                  key={choice.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  autoFocus={selected}
                  className={`flex w-full cursor-pointer items-start gap-[10px] rounded-md border-0 px-3 py-[9px] text-left ${
                    selected
                      ? 'bg-(--surface-hover) text-(--text-primary)'
                      : 'bg-transparent text-(--text-primary) hover:bg-(--surface-hover)'
                  }`}
                  onClick={() => pick(choice.value)}
                >
                  <Icon name={choice.icon} size={16} color="var(--text-tertiary)" className="mt-[2px] flex-none" />
                  <span className="min-w-0 flex-1">
                    <span className="block font-sans text-[13px] font-semibold leading-normal">{choice.label}</span>
                    <span className="mt-[2px] block font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                      {choice.description}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </span>
      {error && !confirming && (
        <span role="alert" className="font-sans text-[11.5px] font-normal leading-normal text-(--status-error)">
          {error}
        </span>
      )}
      {change.confirmDialog(nativeMemory)}
    </span>
  )
}

/** Changing a session's visibility: widening applies at once, tightening asks first with the memory caveat. */
export function useSessionVisibilityChange({
  sessionId,
  effective,
  onChanged
}: {
  sessionId: string
  effective: SessionVisibility
  onChanged: (next: { visibility: SessionVisibility; state: 'pending' | 'applied'; sharedWith: string[] }) => void
}) {
  const t = useTranslations('Sessions.visibility')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const apply = async (next: MutableSessionVisibility) => {
    setBusy(true)
    setError(null)
    try {
      const result = await putSessionVisibility(sessionId, next)
      setConfirming(false)
      onChanged({ visibility: result.visibility, state: result.state, sharedWith: result.sharedWith })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const pick = (next: MutableSessionVisibility) => {
    if (busy || next === effective) return
    setError(null)
    // Tightening surfaces the memory caveat first; widening never cascades and applies immediately.
    if (next === 'private') setConfirming(true)
    else void apply('org')
  }

  const confirmDialog = (nativeMemory: boolean) =>
    confirming ? (
      <ConfirmationDialog
        title={t('makePrivateTitle')}
        confirmLabel={t('makePrivate')}
        busy={busy}
        error={error}
        onConfirm={() => void apply('private')}
        onClose={() => {
          setConfirming(false)
          setError(null)
        }}
      >
        {nativeMemory ? <>{t('nativeMemoryWarning')}</> : <>{t('managedMemoryWarning')}</>}
      </ConfirmationDialog>
    ) : null

  return { busy, error, confirming, pick, confirmDialog }
}
