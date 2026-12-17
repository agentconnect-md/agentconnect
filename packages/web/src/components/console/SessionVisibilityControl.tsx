// No 'use client' here: this module is imported only by client components
// (SessionDetailView), so it's already in the client bundle — and keeping the
// directive off avoids Next's "props must be serializable" entry-file check on
// the onChanged callback.

// Session visibility badge, and for its owner a private/org toggle that applies at once (session-visibility.md §4.3, §6).
import { useState } from 'react'
import { Icon } from '@/components/ui'
import { DropdownMenu, MenuRadioGroup, MenuRadioItem } from '@/components/ui/DropdownMenu'
import { Spinner } from '@/components/marks'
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
  const { busy, error } = change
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
  return (
    <span className="inline-flex items-center gap-[6px]">
      <DropdownMenu
        align="start"
        sideOffset={7}
        ariaLabel={t('sessionVisibility')}
        className="z-50 w-[300px] max-w-[calc(100vw-32px)] rounded-[9px] border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-lg)"
        trigger={
          <button
            type="button"
            title={state === 'pending' ? (nativeMemory ? t('waiting') : t('waitingWithMemory')) : current.description}
            disabled={busy}
            aria-label={`${t('sessionVisibility')}: ${current.label}`}
            className="inline-flex h-[26px] flex-none cursor-pointer items-center gap-[6px] rounded-sm border-0 bg-transparent p-0 font-sans text-[12.5px] font-medium leading-normal text-(--text-primary) hover:text-(--brand) focus-visible:outline-none focus-visible:shadow-(--focus-ring) disabled:cursor-default disabled:opacity-60"
          >
            <Icon name={current.icon} size={13} color="var(--text-tertiary)" />
            {current.label}
            {state === 'pending' ? (
              <Spinner size={10} />
            ) : (
              <Icon name="chevron-down" size={12} color="var(--text-tertiary)" />
            )}
          </button>
        }
      >
        <MenuRadioGroup value={effective} onValueChange={(next) => change.pick(next as MutableSessionVisibility)}>
          {choices.map((choice) => {
            const selected = choice.value === effective
            return (
              <MenuRadioItem
                key={choice.value}
                value={choice.value}
                className={`flex w-full cursor-pointer items-start gap-[10px] rounded-md border-0 px-3 py-[9px] text-left ${
                  selected
                    ? 'bg-(--surface-hover) text-(--text-primary)'
                    : 'bg-transparent text-(--text-primary) hover:bg-(--surface-hover)'
                }`}
              >
                <Icon name={choice.icon} size={16} color="var(--text-tertiary)" className="mt-[2px] flex-none" />
                <span className="min-w-0 flex-1">
                  <span className="block font-sans text-[13px] font-semibold leading-normal">{choice.label}</span>
                  <span className="mt-[2px] block font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                    {choice.description}
                  </span>
                </span>
              </MenuRadioItem>
            )
          })}
        </MenuRadioGroup>
      </DropdownMenu>
      {error && (
        <span role="alert" className="font-sans text-[11.5px] font-normal leading-normal text-(--status-error)">
          {error}
        </span>
      )}
    </span>
  )
}

/** Changing a session's visibility: either way applies at once, since the owner can change it back (§4.3). */
export function useSessionVisibilityChange({
  sessionId,
  effective,
  onChanged
}: {
  sessionId: string
  effective: SessionVisibility
  onChanged: (next: { visibility: SessionVisibility; state: 'pending' | 'applied'; sharedWith: string[] }) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const apply = async (next: MutableSessionVisibility) => {
    setBusy(true)
    setError(null)
    try {
      const result = await putSessionVisibility(sessionId, next)
      onChanged({ visibility: result.visibility, state: result.state, sharedWith: result.sharedWith })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const pick = (next: MutableSessionVisibility) => {
    if (!busy && next !== effective) void apply(next)
  }

  return { busy, error, pick }
}
