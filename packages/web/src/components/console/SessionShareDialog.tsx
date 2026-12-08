'use client'

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { AnchoredFlyout } from '@/components/ui/AnchoredFlyout'
import { PlatformMark, Spinner } from '@/components/marks'
import { Scrim } from '@/components/console/Scrim'
import { useSessionVisibilityChange } from '@/components/console/SessionVisibilityControl'
import { ShareAvatar, useSharePool } from '@/components/console/VisibilityField'
import { useConsoleData } from '@/lib/data-context'
import {
  memberDisplayName,
  putSessionVisibility,
  type MemberDto,
  type MutableSessionVisibility,
  type ScheduleAudience,
  type SessionVisibility
} from '@/lib/api'
import type { Agent } from '@/lib/data'

export interface ShareVisibility {
  sessionId: string
  visibility: SessionVisibility | undefined
  state?: 'pending' | 'applied' | null
  canChange: boolean
  loading?: boolean
  externalProvider?: string | null
  externalResolution?: 'pending' | 'settled' | 'invalid' | null
  feishuRegion?: 'feishu' | 'lark' | null
  /** Who a `schedule` session's schedule shows it to. */
  scheduleAudience?: ScheduleAudience | null
  nativeMemory?: boolean
  /** Members a direct session is shared with beside its owner; absent until its detail is read. */
  sharedWith?: string[]
  /** The member who owns the session, when its owner is a console member. */
  ownerUserId?: string | null
  /** The session's agent, whose audience bounds who may be added. */
  agentId?: string | null
  onChanged: (next: { visibility: SessionVisibility; state: 'pending' | 'applied'; sharedWith?: string[] }) => void
}

interface ShareDialogProps {
  title: string
  place: string | null
  platform: string
  link: string
  visibility: ShareVisibility | null
  onClose: () => void
}

const SECTION_TITLE = 'font-sans text-[14px] font-semibold leading-normal text-(--text-primary)'
const ERROR = 'font-sans text-[12px] font-normal leading-normal text-(--status-error)'

function providerName(provider: string | null | undefined, region: 'feishu' | 'lark' | null | undefined): string {
  if (provider === 'slack') return 'Slack'
  if (provider === 'github') return 'GitHub'
  if (provider === 'feishu') return region === 'lark' ? 'Lark' : region === 'feishu' ? 'Feishu' : 'Feishu/Lark'
  return 'External'
}

/** Who may be added: members and service accounts who can use the agent, less the owner and those already listed. */
function addable(
  pool: readonly MemberDto[],
  agent: Pick<Agent, 'visibility' | 'sharedWith'> | undefined,
  ownerUserId: string | null | undefined,
  listed: readonly string[]
): MemberDto[] {
  return pool.filter(
    (m) =>
      m.userId !== ownerUserId &&
      !listed.includes(m.userId) &&
      (m.role === 'owner' || agent?.visibility === 'org' || (agent?.sharedWith ?? []).includes(m.userId))
  )
}

// Keep success feedback mounted after the dialog closes, including in task threads.
export function SessionShareDialog({ open, ...props }: ShareDialogProps & { open: boolean }) {
  const t = useTranslations('Sessions.share')
  const [copied, setCopied] = useState<number | null>(null)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(null), 3000)
    return () => clearTimeout(timer)
  }, [copied])

  if (!open && !copied) return null
  // Escape the header or side panel's stacking context on every share entry point.
  return createPortal(
    <>
      {open ? (
        <ShareDialogContent
          {...props}
          onCopied={() => {
            setCopied(Date.now())
            props.onClose()
          }}
        />
      ) : null}
      {copied ? (
        <div
          role="status"
          className="pointer-events-none fixed bottom-6 left-1/2 z-50 flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2 rounded-md border border-(--border-default) bg-(--surface-card) px-4 py-3 font-sans text-[13px] font-medium leading-normal text-(--text-primary) shadow-(--shadow-md)"
        >
          <Icon name="check" size={15} />
          {t('linkCopied')}
        </div>
      ) : null}
    </>,
    document.body
  )
}

function ShareDialogContent({
  title,
  place,
  platform,
  link,
  visibility,
  onClose,
  onCopied
}: ShareDialogProps & { onCopied: () => void }) {
  const t = useTranslations('Sessions.share')
  const tv = useTranslations('Sessions.visibility')
  const titleId = useId()
  const [copying, setCopying] = useState(false)
  const [manualLink, setManualLink] = useState<string | null>(null)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const effective: SessionVisibility = visibility?.visibility ?? 'org'
  const change = useSessionVisibilityChange({
    sessionId: visibility?.sessionId ?? '',
    effective,
    onChanged: (next) => visibility?.onChanged(next)
  })
  // A direct session's audience is its owner, the members on its list, and everyone while `org`.
  const direct = !!visibility && (effective === 'private' || effective === 'org') && !visibility.externalProvider
  const card = (opts: {
    key: string
    mark: React.ReactNode
    label: string
    description: string
    selected: boolean
    onPick?: () => void
  }) => {
    const body = (
      <>
        <span className="flex h-9 w-9 flex-none items-center justify-center rounded-full bg-(--surface-card) shadow-(--shadow-xs)">
          {opts.mark}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-sans text-[14px] font-semibold leading-normal text-(--text-primary)">
            {opts.label}
          </span>
          <span className="mt-[2px] block font-sans text-[13px] font-normal leading-[1.5] text-(--text-secondary)">
            {opts.description}
          </span>
        </span>
        {visibility?.state === 'pending' && opts.selected ? <Spinner size={12} /> : null}
      </>
    )
    const cls = `flex w-full items-center gap-3 rounded-[10px] border px-4 py-3 text-left ${
      opts.selected ? 'border-(--border-strong) bg-(--surface-hover)' : 'border-(--border-default) bg-(--surface-card)'
    }`
    return opts.onPick ? (
      <button
        key={opts.key}
        type="button"
        role="radio"
        aria-checked={opts.selected}
        disabled={change.busy}
        className={`${cls} cursor-pointer transition-colors hover:border-(--border-strong) disabled:cursor-default`}
        onClick={opts.onPick}
      >
        {body}
      </button>
    ) : (
      <div key={opts.key} data-share-audience="" className={cls}>
        {body}
      </div>
    )
  }

  const audience = () => {
    if (!visibility) return null
    if (effective === 'external') {
      const provider = providerName(visibility.externalProvider, visibility.feishuRegion)
      const description =
        visibility.externalResolution === 'settled'
          ? visibility.externalProvider === 'github'
            ? tv('repoAccess')
            : visibility.externalProvider === 'slack'
              ? tv('channelAccess')
              : tv('conversationAccess')
          : tv('accessUnverified', { provider })
      return card({
        key: 'external',
        mark: (
          <span className="flex h-[18px] w-[18px] items-center justify-center">
            <PlatformMark platform={platform} fillPct={100} />
          </span>
        ),
        label: place ? t('placeMembers', { place, provider }) : tv('externalMembers', { provider }),
        description,
        selected: true
      })
    }
    // The agent's editors hold it, not a choice anyone makes, so it reads as the one audience.
    if (effective === 'editors') {
      return card({
        key: 'editors',
        mark: <Icon name="lock" size={17} color="var(--text-secondary)" />,
        label: tv('editors'),
        description: tv('editorsTitle'),
        selected: true
      })
    }
    // A schedule's audience changes on the schedule, never here; one with no schedule left is organization owners'.
    if (effective === 'schedule') {
      const selected = visibility.scheduleAudience === 'selected'
      return card({
        key: 'schedule',
        mark: <Icon name="lock" size={17} color="var(--text-secondary)" />,
        label: selected ? tv('schedule') : tv('owners'),
        description: selected ? tv('scheduleTitle') : tv('ownersTitle'),
        selected: true
      })
    }
    const choices: { value: MutableSessionVisibility; icon: string; label: string; description: string }[] = [
      { value: 'org', icon: 'globe', label: tv('everyone'), description: tv('everyoneTitle') },
      { value: 'private', icon: 'lock', label: tv('private'), description: tv('privateTitle') }
    ]
    // The owner picks between the two; anyone else reads the one that holds.
    const shown = visibility.canChange && !visibility.loading ? choices : choices.filter((c) => c.value === effective)
    return (
      <div
        role={visibility.canChange ? 'radiogroup' : undefined}
        aria-labelledby={`${titleId}-who`}
        className="flex flex-col gap-2"
      >
        {shown.map((choice) =>
          card({
            key: choice.value,
            mark: <Icon name={choice.icon} size={17} color="var(--text-secondary)" />,
            label: choice.label,
            description: choice.description,
            selected: choice.value === effective,
            ...(visibility.canChange && !visibility.loading ? { onPick: () => change.pick(choice.value) } : {})
          })
        )}
      </div>
    )
  }

  const onCopy = async () => {
    setCopying(true)
    const absoluteLink = new URL(link, window.location.href).href
    try {
      await navigator.clipboard.writeText(absoluteLink)
    } catch {
      if (active.current) {
        setManualLink(absoluteLink)
        setCopying(false)
      }
      return
    }
    if (active.current) onCopied()
  }

  return (
    <Scrim onEscape={onClose}>
      <div
        className="modal max-w-[520px]"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-share-dialog=""
      >
        <div className="modalhead">
          <span id={titleId} className="min-w-0 flex-1 truncate font-sans text-[18px] font-semibold leading-normal">
            {t('title', { title })}
          </span>
          <button type="button" className="iconbtn" aria-label={t('close')} onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className={`modalbody flex flex-col ${direct ? 'gap-5' : 'gap-2'}`}>
          {visibility && direct ? (
            <DirectAudience
              visibility={visibility}
              effective={effective === 'private' ? 'private' : 'org'}
              change={change}
            />
          ) : visibility ? (
            <>
              <div id={`${titleId}-who`} className={SECTION_TITLE}>
                {t('whoCanSee')}
              </div>
              {audience()}
              {change.error && !change.confirming ? (
                <div role="alert" className={ERROR}>
                  {change.error}
                </div>
              ) : null}
            </>
          ) : null}
          {manualLink ? (
            <div className="flex flex-col gap-2">
              <p role="alert" className="font-sans text-[12px] font-normal leading-normal text-(--text-secondary)">
                {t('copyFailed')}
              </p>
              <textarea
                className="inp w-full resize-none font-mono text-[12px]"
                aria-label={t('copyLink')}
                value={manualLink}
                readOnly
                rows={3}
                autoFocus
                onFocus={(event) => event.currentTarget.select()}
              />
            </div>
          ) : null}
        </div>
        <div className="modalfoot justify-end">
          <Button
            variant="primary"
            disabled={copying || change.busy || change.confirming}
            onClick={() => void onCopy()}
          >
            {copying ? <Spinner size={15} /> : <Icon name="link" size={15} />}
            {t('copyLink')}
          </Button>
        </div>
      </div>
      {change.confirmDialog(visibility?.nativeMemory ?? false)}
    </Scrim>
  )
}

/** A direct session's owner adds and removes members and picks its general access; anyone else reads them. */
function DirectAudience({
  visibility,
  effective,
  change
}: {
  visibility: ShareVisibility
  effective: MutableSessionVisibility
  change: ReturnType<typeof useSessionVisibilityChange>
}) {
  const t = useTranslations('Sessions.share')
  const tv = useTranslations('Sessions.visibility')
  const peopleId = useId()
  const accessId = useId()
  const { pool, accountIds } = useSharePool()
  const { agents } = useConsoleData()
  const byId = useMemo(() => new Map(pool.map((m) => [m.userId, m])), [pool])
  const me = pool.find((m) => m.isCurrentUser)?.userId
  const editable = visibility.canChange && !visibility.loading

  // The shown list follows the stored one, except while a save of ours is in flight.
  const stored = visibility.sharedWith
  const storedKey = (stored ?? []).join('\n')
  const [list, setList] = useState<string[]>(stored ?? [])
  const [seen, setSeen] = useState(storedKey)
  const [saving, setSaving] = useState<{ userId: string; adding: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (storedKey !== seen && saving === null) {
    setSeen(storedKey)
    setList(stored ?? [])
  }

  const save = async (next: string[], userId: string, adding: boolean) => {
    const previous = list
    if (adding) setList(next)
    setSaving({ userId, adding })
    setError(null)
    try {
      const result = await putSessionVisibility(visibility.sessionId, effective, next)
      setList(result.sharedWith)
      visibility.onChanged({ visibility: result.visibility, state: result.state, sharedWith: result.sharedWith })
    } catch (e) {
      setList(previous)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(null)
    }
  }
  const busy = saving !== null || change.busy

  const agent = agents.find((a) => a.id === visibility.agentId)
  const candidates = editable ? addable(pool, agent, visibility.ownerUserId, list) : []
  const owner = visibility.ownerUserId ? byId.get(visibility.ownerUserId) : undefined
  const listed = list.map((id) => byId.get(id)).filter((m): m is MemberDto => !!m)
  const nameOf = (m: MemberDto) => (m.userId === me ? t('you', { name: memberDisplayName(m) }) : memberDisplayName(m))

  const row = (m: MemberDto, end: React.ReactNode) => (
    <li key={m.userId} data-share-person={m.userId} className="flex min-h-11 items-center gap-3 py-[6px]">
      <ShareAvatar member={m} account={accountIds.has(m.userId)} size={32} fontSize={12} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
          {nameOf(m)}
        </span>
        {m.email ? <span className="mono block truncate text-[11px] text-(--text-tertiary)">{m.email}</span> : null}
      </span>
      {end}
    </li>
  )

  const choices: AccessChoice[] = [
    { value: 'private', icon: 'lock', label: t('restricted') },
    { value: 'org', icon: 'globe', label: tv('everyone') }
  ]
  const current = choices.find((c) => c.value === effective)!

  return (
    <>
      {editable ? (
        <AddPeople
          candidates={candidates}
          accountIds={accountIds}
          disabled={busy}
          adding={saving?.adding === true}
          onPick={(m) => void save([...list, m.userId], m.userId, true)}
        />
      ) : null}
      {owner || listed.length > 0 ? (
        <section className="flex flex-col gap-1" aria-labelledby={peopleId}>
          <div id={peopleId} className={SECTION_TITLE}>
            {t('peopleWithAccess')}
          </div>
          <ul className="m-0 flex list-none flex-col p-0" aria-labelledby={peopleId}>
            {owner
              ? row(
                  owner,
                  <span className="flex-none font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)">
                    {t('owner')}
                  </span>
                )
              : null}
            {listed.map((m) =>
              row(
                m,
                saving?.userId === m.userId ? (
                  <span className="flex h-7 w-7 flex-none items-center justify-center" aria-busy="true">
                    <Spinner size={14} />
                  </span>
                ) : editable ? (
                  <button
                    type="button"
                    className="iconbtn h-7 w-7 flex-none focus-visible:shadow-(--focus-ring) focus-visible:outline-none disabled:cursor-default disabled:opacity-60"
                    aria-label={t('remove', { name: memberDisplayName(m) })}
                    title={t('remove', { name: memberDisplayName(m) })}
                    disabled={busy}
                    onClick={() =>
                      void save(
                        list.filter((id) => id !== m.userId),
                        m.userId,
                        false
                      )
                    }
                  >
                    <Icon name="x" size={14} />
                  </button>
                ) : null
              )
            )}
          </ul>
        </section>
      ) : null}
      {error ? (
        <div role="alert" className={ERROR}>
          {error}
        </div>
      ) : null}
      <section className="flex flex-col gap-2" aria-labelledby={accessId}>
        <div id={accessId} className={SECTION_TITLE}>
          {t('generalAccess')}
        </div>
        <div data-share-access={current.value} className="flex min-w-0 items-center gap-3">
          <span className="flex h-9 w-9 flex-none items-center justify-center rounded-full bg-(--surface-card) shadow-(--shadow-xs)">
            <Icon name={current.icon} size={17} color="var(--text-secondary)" />
          </span>
          {editable ? (
            <AccessMenu
              choices={choices}
              current={current}
              labelledBy={accessId}
              busy={busy}
              pending={visibility.state === 'pending'}
              onPick={change.pick}
            />
          ) : (
            <span className="flex min-w-0 items-center gap-2 font-sans text-[14px] font-semibold leading-normal text-(--text-primary)">
              <span className="truncate">{current.label}</span>
              {visibility.state === 'pending' ? <Spinner size={11} /> : null}
            </span>
          )}
        </div>
        {change.error && !change.confirming ? (
          <div role="alert" className={ERROR}>
            {change.error}
          </div>
        ) : null}
      </section>
    </>
  )
}

type AccessChoice = { value: MutableSessionVisibility; icon: string; label: string }

/** The owner's general access dropdown: the current choice, and a menu of both with a check on the current one. */
function AccessMenu({
  choices,
  current,
  labelledBy,
  busy,
  pending,
  onPick
}: {
  choices: AccessChoice[]
  current: AccessChoice
  labelledBy: string
  busy: boolean
  pending: boolean
  onPick: (value: MutableSessionVisibility) => void
}) {
  const t = useTranslations('Sessions.share')
  const valueId = useId()
  return (
    <AnchoredFlyout
      ariaLabel={t('generalAccess')}
      align="start"
      width={220}
      estimatedHeight={12 + choices.length * 34}
      triggerClassName="flex min-w-0 items-center gap-2"
      trigger={({ open, menuId, toggle }) => (
        <>
          <button
            type="button"
            aria-labelledby={`${labelledBy} ${valueId}`}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            // aria-disabled keeps focus on the button while a save runs, so it can return here after a pick.
            aria-disabled={busy}
            data-share-access-trigger=""
            className={`inline-flex min-w-0 items-center gap-[6px] rounded-md border-0 bg-transparent px-2 py-[5px] font-sans text-[14px] font-semibold leading-normal text-(--text-primary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none ${
              busy ? 'cursor-default opacity-60' : 'cursor-pointer hover:bg-(--surface-hover)'
            }`}
            onClick={() => {
              if (!busy) toggle()
            }}
            onKeyDown={(event) => {
              if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !open && !busy) {
                event.preventDefault()
                toggle()
              }
            }}
          >
            <span id={valueId} className="truncate">
              {current.label}
            </span>
            <Icon
              name="chevron-down"
              size={14}
              color="var(--text-tertiary)"
              className={`flex-none transition-transform ${open ? 'rotate-180' : ''}`}
            />
          </button>
          {pending ? <Spinner size={11} /> : null}
        </>
      )}
    >
      {({ close }) => (
        <AccessMenuItems
          choices={choices}
          current={current.value}
          onDismiss={() => close(true)}
          onPick={(value) => {
            // Restricting opens its confirmation, which takes focus instead of the button.
            close(value === current.value || value !== 'private')
            if (value !== current.value) onPick(value)
          }}
        />
      )}
    </AnchoredFlyout>
  )
}

/** The open menu: focuses the current choice, arrows move between the two, Enter or Space picks. */
function AccessMenuItems({
  choices,
  current,
  onPick,
  onDismiss
}: {
  choices: AccessChoice[]
  current: MutableSessionVisibility
  onPick: (value: MutableSessionVisibility) => void
  onDismiss: () => void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const items = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])]
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const all = items()
      ;(all.find((b) => b.getAttribute('aria-checked') === 'true') ?? all[0])?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = items()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    const next =
      event.key === 'ArrowDown'
        ? (at + 1) % all.length
        : event.key === 'ArrowUp'
          ? (at - 1 + all.length) % all.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? all.length - 1
              : null
    if (next !== null) {
      event.preventDefault()
      all[next]?.focus()
    } else if (event.key === 'Tab') {
      event.preventDefault()
      onDismiss()
    }
  }
  return (
    <div ref={listRef} onKeyDown={onKeyDown}>
      {choices.map((choice) => {
        const on = choice.value === current
        return (
          <button
            key={choice.value}
            type="button"
            role="menuitemradio"
            aria-checked={on}
            tabIndex={-1}
            data-share-access-choice={choice.value}
            className={`fopt focus-visible:bg-(--surface-hover) focus-visible:outline-none ${on ? 'on' : ''}`}
            onClick={() => onPick(choice.value)}
          >
            <span className="flex w-4 flex-none items-center justify-center">
              {on ? <Icon name="check" size={15} color="var(--brand)" /> : null}
            </span>
            <span className="min-w-0 flex-1 truncate">{choice.label}</span>
          </button>
        )
      })}
    </div>
  )
}

/** The owner's "Add people" field: typing filters who may be added, and picking one adds them. */
function AddPeople({
  candidates,
  accountIds,
  disabled,
  adding,
  onPick
}: {
  candidates: MemberDto[]
  accountIds: ReadonlySet<string>
  disabled: boolean
  adding: boolean
  onPick: (member: MemberDto) => void
}) {
  const t = useTranslations('Sessions.share')
  const tc = useTranslations('Common.visibility')
  const listId = useId()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const q = query.trim().toLowerCase()
  const options = candidates.filter(
    (m) => !q || memberDisplayName(m).toLowerCase().includes(q) || (m.email ?? '').toLowerCase().includes(q)
  )
  const shown = open && !disabled && options.length > 0
  const activeOption = shown ? options[Math.min(activeIndex, options.length - 1)] : undefined
  const optionId = (m: MemberDto) => `${listId}-${m.userId}`

  const pick = (m: MemberDto) => {
    setQuery('')
    setOpen(false)
    setActiveIndex(0)
    onPick(m)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!shown) {
        setOpen(true)
        setActiveIndex(0)
        return
      }
      const index = Math.min(activeIndex, options.length - 1)
      setActiveIndex(
        event.key === 'ArrowDown' ? (index + 1) % options.length : (index - 1 + options.length) % options.length
      )
    } else if (event.key === 'Enter' && activeOption) {
      event.preventDefault()
      pick(activeOption)
    } else if (event.key === 'Escape' && shown) {
      // Close the suggestions, not the dialog.
      event.preventDefault()
      setOpen(false)
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="inp gap-2">
        <Icon name="user-plus" size={15} color="var(--text-tertiary)" className="flex-none" />
        <input
          type="text"
          role="combobox"
          aria-label={t('addPeople')}
          aria-autocomplete="list"
          aria-expanded={shown}
          aria-controls={listId}
          aria-activedescendant={activeOption ? optionId(activeOption) : undefined}
          aria-busy={adding}
          placeholder={t('addPeople')}
          value={query}
          autoComplete="off"
          className="min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-[13px] font-normal leading-normal text-(--text-primary) outline-none placeholder:text-(--text-tertiary)"
          onChange={(event) => {
            setQuery(event.target.value)
            setOpen(true)
            setActiveIndex(0)
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
        {adding ? <Spinner size={13} /> : null}
      </div>
      <ul
        id={listId}
        role="listbox"
        aria-label={t('addPeople')}
        hidden={!shown}
        className="m-0 max-h-[220px] list-none overflow-auto rounded-md border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-xs)"
      >
        {shown
          ? options.map((m) => {
              const on = m === activeOption
              return (
                <li
                  key={m.userId}
                  id={optionId(m)}
                  role="option"
                  aria-selected={on}
                  className={`flex cursor-pointer items-center gap-[10px] rounded-md px-2 py-[6px] ${
                    on ? 'bg-(--surface-hover)' : 'hover:bg-(--surface-hover)'
                  }`}
                  // Keep focus in the field so the pick lands before blur closes the list.
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(options.indexOf(m))}
                  onClick={() => pick(m)}
                >
                  <ShareAvatar member={m} account={accountIds.has(m.userId)} size={26} fontSize={10} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-sans text-[12.5px] font-medium leading-normal text-(--text-primary)">
                      {memberDisplayName(m)}
                    </span>
                    <span className="mono truncate text-[11px] text-(--text-tertiary)">
                      {m.email ?? (accountIds.has(m.userId) ? tc('serviceAccount') : m.role)}
                    </span>
                  </span>
                </li>
              )
            })
          : null}
      </ul>
    </div>
  )
}
