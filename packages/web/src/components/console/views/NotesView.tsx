'use client'

// The Notes list (`/notes`, notes.md §7.2): one row per set of notes the viewer can see, filtered by kind and week.
import { useCallback, useMemo, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import useSWRInfinite from 'swr/infinite'
import { useFormatter, useLocale, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { LoadingState, PlatformMark } from '@/components/marks'
import { ApiError, listNotes, type NotesDto, type NotesPageDto } from '@/lib/api'
import { ARTIFACTS_NOT_ENABLED, artifactsContentDomain } from '@/lib/artifact'
import {
  formatWeekRange,
  NOTES_PAGE_SIZE,
  notesFiltersQuery,
  readNotesFilters,
  recentWeeks,
  type NotesFilters
} from '@/lib/notes'
import { agentLabel } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

const GRID = 'grid-cols-[minmax(0,2.4fr)_1fr_1fr_.9fr_.9fr] gap-3'

export default function NotesView() {
  const params = useSearchParams()
  const router = useRouter()
  const { orgPath } = useOrgs()
  const filters = readNotesFilters(params)
  const navigate = useCallback(
    (next: NotesFilters) => {
      const query = notesFiltersQuery(next)
      router.replace(orgPath(query ? `/notes?${query}` : '/notes'), { scroll: false })
    },
    [orgPath, router]
  )
  // A deployment without artifacts has no notes (artifacts.md §12).
  if (artifactsContentDomain() === undefined) return <NotEnabled />
  const key = notesFiltersQuery(filters)
  return (
    <div className="wrap max-desktop:pt-3 max-desktop:pb-24">
      <NotesFiltersBar filters={filters} onFilters={navigate} />
      {/* A new filter set starts over at one page. */}
      <NotesList key={key} filters={filters} onClear={() => navigate({ kind: null, week: null })} />
    </div>
  )
}

function NotEnabled() {
  const t = useTranslations('Notes.list')
  return (
    <div className="wrap max-desktop:p-4">
      <StateCard icon="info" title={t('notEnabled')} state="not-enabled" />
    </div>
  )
}

function StateCard({
  icon,
  title,
  children,
  state,
  warn = false
}: {
  icon: string
  title: string
  children?: ReactNode
  state: string
  warn?: boolean
}) {
  return (
    <div
      data-notes-state={state}
      role={warn ? 'alert' : undefined}
      className="card flex flex-col items-center gap-3 px-6 py-[44px] text-center max-desktop:mx-4"
    >
      <span className="flex h-[46px] w-[46px] items-center justify-center rounded-[11px] border border-(--border-subtle) bg-(--surface-sunken)">
        <Icon name={icon} size={22} color={warn ? 'var(--amber-500)' : 'var(--text-tertiary)'} />
      </span>
      <div className="font-sans text-[15px] font-semibold leading-normal">{title}</div>
      {children}
    </div>
  )
}

function NotesFiltersBar({ filters, onFilters }: { filters: NotesFilters; onFilters: (next: NotesFilters) => void }) {
  const t = useTranslations('Notes.list')
  const locale = useLocale()
  const weeks = useMemo(() => {
    const recent = recentWeeks(new Date())
    // A week picked from a link outside the recent ones still shows as chosen.
    return filters.week && !recent.includes(filters.week) ? [filters.week, ...recent] : recent
  }, [filters.week])
  const kinds = [
    { v: null, label: t('kind.all') },
    { v: 'group' as const, label: t('kind.group') },
    { v: 'direct' as const, label: t('kind.direct') }
  ]
  return (
    <div className="mb-4 flex flex-wrap items-center gap-[10px] max-desktop:mx-4" data-notes-filters="">
      <div className="pillbar" role="group" aria-label={t('kind.label')}>
        {kinds.map((option) => (
          <button
            key={option.v ?? 'all'}
            type="button"
            className={filters.kind === option.v ? 'pill on' : 'pill'}
            aria-pressed={filters.kind === option.v}
            data-kind={option.v ?? 'all'}
            onClick={() => onFilters({ ...filters, kind: option.v })}
          >
            {option.label}
          </button>
        ))}
      </div>
      <select
        className="inp w-auto"
        aria-label={t('week.label')}
        data-filter="week"
        value={filters.week ?? ''}
        onChange={(e) => onFilters({ ...filters, week: e.target.value || null })}
      >
        <option value="">{t('week.all')}</option>
        {weeks.map((week) => (
          <option key={week} value={week}>
            {formatWeekRange(week, locale)}
          </option>
        ))}
      </select>
    </div>
  )
}

type Page = NotesPageDto & { cursor: string }

function NotesList({ filters, onClear }: { filters: NotesFilters; onClear: () => void }) {
  const t = useTranslations('Notes.list')
  const { activeOrg } = useOrgs()
  const kind = filters.kind ?? ''
  const week = filters.week ?? ''
  const { data, error, isLoading, size, setSize, mutate } = useSWRInfinite<Page>(
    // A cursor that names its own page again ends the list rather than looping on one key.
    (_index, previous: Page | null) =>
      previous && (!previous.nextCursor || previous.nextCursor === previous.cursor)
        ? null
        : consoleKeys.orgNotes(activeOrg?.id, kind, week, previous?.nextCursor ?? ''),
    async ([, orgId, , k, w, cursor]: readonly [string, string, string, string, string, string]) => ({
      ...(await listNotes(
        { kind: (k || null) as NotesFilters['kind'], week: w || null },
        { orgId, limit: NOTES_PAGE_SIZE, ...(cursor ? { cursor } : {}) }
      )),
      cursor
    }),
    { revalidateFirstPage: false }
  )
  const pages = data ?? []
  const seen = new Set<string>()
  const rows = pages.flatMap((p) => p.notes).filter((n) => !seen.has(n.artifactId) && seen.add(n.artifactId))
  const last = pages.at(-1)
  const more = Boolean(last?.nextCursor && last.nextCursor !== last.cursor)
  const loadingMore = size > pages.length && !error

  if (error instanceof ApiError && error.code === ARTIFACTS_NOT_ENABLED) return <NotEnabled />
  if (isLoading && pages.length === 0)
    return (
      <div className="card max-desktop:mx-4">
        <LoadingState size={22} padding={28} />
      </div>
    )
  if (rows.length === 0 && error !== undefined)
    return (
      <StateCard icon="triangle-exclamation-point" title={t('loadFailed')} state="failed" warn>
        <Button variant="secondary" size="sm" onClick={() => void mutate()}>
          {t('retry')}
        </Button>
      </StateCard>
    )
  if (rows.length === 0)
    return filters.kind || filters.week ? (
      <StateCard icon="funnel-x" title={t('noMatches')} state="no-matches">
        <Button variant="secondary" size="sm" onClick={onClear}>
          {t('clearFilters')}
        </Button>
      </StateCard>
    ) : (
      <StateCard icon="notebook-text" title={t('empty')} state="empty" />
    )

  return (
    <>
      <div className="card max-desktop:mx-4 max-desktop:overflow-hidden max-desktop:rounded-lg" data-notes-list="">
        <div className={`row h ${GRID} hidden desktop:grid`}>
          <span>{t('columns.title')}</span>
          <span>{t('columns.kind')}</span>
          <span>{t('columns.agent')}</span>
          <span>{t('columns.week')}</span>
          <span>{t('columns.written')}</span>
        </div>
        {rows.map((row, index) => (
          <NotesRow key={row.artifactId} row={row} first={index === 0} />
        ))}
      </div>
      {error !== undefined ? (
        <div role="alert" className="mt-3 text-center font-sans text-[12.5px] text-(--status-error)">
          {t('loadFailed')}
        </div>
      ) : more || loadingMore ? (
        <div className="mt-3 flex justify-center max-desktop:px-4">
          <button
            type="button"
            className="lnk text-[12px]"
            data-notes-more=""
            disabled={loadingMore}
            onClick={() => void setSize(size + 1)}
          >
            {loadingMore ? t('loadingMore') : t('loadMore')}
          </button>
        </div>
      ) : null}
    </>
  )
}

function useWrittenLabel(): (iso: string) => string {
  const format = useFormatter()
  return (iso) => {
    const date = new Date(iso)
    // A week back, relative time stops helping.
    if (Date.now() - date.getTime() > 7 * 86_400_000) return format.dateTime(date, { dateStyle: 'medium' })
    return format.relativeTime(date, { now: Date.now(), style: 'narrow' })
  }
}

function NotesRow({ row, first }: { row: NotesDto; first: boolean }) {
  const t = useTranslations('Notes')
  const locale = useLocale()
  const { orgPath } = useOrgs()
  const { integrations, agents } = useConsoleData()
  const written = useWrittenLabel()
  const platform = integrations.find((i) => i.id === row.integrationId)?.platform
  // Two agents reading one archive each keep their own notes of a conversation, so a row says whose it is.
  const writer = agents.find((a) => a.id === row.agentId)
  const agent = writer ? agentLabel(writer) : ''
  const kind = t(`kind.${row.kind}`)
  const week = formatWeekRange(row.week, locale)
  return (
    <Link
      href={orgPath(`/notes/${encodeURIComponent(row.artifactId)}`)}
      data-notes-row={row.artifactId}
      className={`row click ${GRID} items-center text-(--text-primary) no-underline max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
        first ? '' : 'max-desktop:border-t max-desktop:border-(--border-subtle)'
      }`}
    >
      <span className="flex min-w-0 items-center gap-[10px] max-desktop:flex-1">
        <span className="flex h-8 w-8 flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken)">
          {platform ? (
            <PlatformMark platform={platform} />
          ) : (
            <Icon name={row.kind === 'group' ? 'users' : 'user'} size={16} color="var(--text-tertiary)" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-sans text-[13px] font-semibold leading-normal max-desktop:text-[14px]">
            {row.title}
          </span>
          <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
            {[kind, agent, week, written(row.writtenAt)].filter(Boolean).join(' · ')}
          </span>
        </span>
      </span>
      <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">{kind}</span>
      <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">{agent}</span>
      <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">{week}</span>
      <span
        title={new Date(row.writtenAt).toLocaleString()}
        className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block"
      >
        {written(row.writtenAt)}
      </span>
    </Link>
  )
}
