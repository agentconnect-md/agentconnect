'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { FilterMultiSelect, type FilterOption } from './FilterSelect'
import { Avatar, Button, Icon } from '@/components/ui'
import { initialsFrom } from '@/lib/auth'
import { Field } from '@/components/ui/Field'
import { saveBlob } from '@/lib/shared-file'
import {
  fetchAuditLogs,
  memberDisplayName,
  type MemberDto,
  type AuditEntry,
  type AuditFilter,
  type AuditPage
} from '@/lib/api'

const muted = 'font-sans text-[12px] leading-normal text-(--text-tertiary)'
const maxDownload = 10000
const defaultExcluded = ['session_start', 'session_end']
const defaultFilter: AuditFilter = { excludeKind: defaultExcluded }

function useKindLabel() {
  const labels = useTranslations('Settings.audit.kinds')
  return (kind: string) => {
    const key = kind as Parameters<typeof labels>[0]
    return labels.has(key) ? labels(key) : kind
  }
}

function PermissionChanges({ changes }: { changes: NonNullable<AuditEntry['changes']> }) {
  const t = useTranslations('Settings.audit')
  const labels = useTranslations('Settings.audit.fields')
  const display = (value: unknown) => {
    if (value === null) return t('unset')
    if (Array.isArray(value) && !value.length) return t('none')
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  }
  return (
    <div className="overflow-hidden rounded-lg border border-(--border-subtle) bg-(--surface-card)">
      {Object.entries(changes).map(([field, change]) => {
        const name = field as Parameters<typeof labels>[0]
        return (
          <div key={field} className="border-t border-(--border-subtle) first:border-t-0">
            <div className="px-3 pt-3 font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
              {labels.has(name) ? labels(name) : field}
            </div>
            <dl className="grid grid-cols-2 gap-3 p-3">
              {(['before', 'after'] as const).map((side) => (
                <div key={side} className="min-w-0">
                  <dt className={muted}>{t(side)}</dt>
                  <dd className="mt-1 font-mono text-[12px] leading-normal break-all whitespace-pre-wrap text-(--text-primary)">
                    {display(change[side])}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )
      })}
    </div>
  )
}

function EventRow({ entry, byActor }: { entry: AuditEntry; byActor: (id: string) => void }) {
  const t = useTranslations('Settings.audit')
  const format = useFormatter()
  const { metadata, actorUserId, actorName, kind } = entry
  const actor =
    actorName ||
    actorUserId ||
    metadata.triggeredBy ||
    (kind === 'session_end'
      ? t('daemon')
      : kind === 'directory_change' || metadata.source === 'directory'
        ? t('directory')
        : t('system'))
  const signIn = kind === 'web_sign_in' || kind === 'device_sign_in'
  const methods = useTranslations('Settings.audit.signInMethods')
  const method = String(metadata.method ?? '') as Parameters<typeof methods>[0]
  const via = signIn && method && methods.has(method) ? methods(method) : method
  const ip = entry.ipAddress ?? t('unknownIp')
  const action = signIn
    ? [via, ip].filter(Boolean).join(' · ')
    : [
        metadata.agentName ?? metadata.name,
        metadata.action ?? metadata.operation ?? metadata.tool ?? metadata.fields ?? entry.frameType ?? entry.sessionId
      ]
        .filter(Boolean)
        .join(' · ')
  const fields = Object.entries({
    id: entry.id,
    createdAt: entry.createdAt,
    actorUserId,
    agentId: entry.agentId,
    daemonId: entry.daemonId,
    sessionId: entry.sessionId,
    frameType: entry.frameType,
    ...metadata,
    ...(signIn ? { ipAddress: ip, method: via } : {})
  })
  const kindLabel = useKindLabel()
  const failed =
    Number(metadata.status) >= 400 || metadata.status === 'error' || metadata.status === 'invalid_arguments'
  return (
    <details className="group border-b border-(--border-subtle) last:border-b-0">
      <summary className="grid cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3 hover:bg-(--surface-hover) desktop:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_auto_auto] [&::-webkit-details-marker]:hidden">
        <div className="min-w-0">
          <div className="truncate font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
            {kindLabel(kind)}
          </div>
          {(action || metadata.status != null) && (
            <div className="mt-1 flex items-center gap-2 font-mono text-[11px] leading-normal text-(--text-secondary)">
              {action && <span className="truncate">{String(action)}</span>}
              {metadata.status != null && (
                <span className={failed ? 'text-(--status-error)' : 'text-(--text-tertiary)'}>
                  {String(metadata.status)}
                </span>
              )}
            </div>
          )}
        </div>
        <span className="truncate font-sans text-[12.5px] leading-normal text-(--text-secondary)">{actor}</span>
        <time dateTime={entry.createdAt} className={muted}>
          {format.dateTime(new Date(entry.createdAt), {
            timeZone: 'UTC',
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23'
          })}{' '}
          UTC
        </time>
        <Icon
          name="chevron-right"
          size={14}
          className="text-(--text-tertiary) transition-transform group-open:rotate-90 max-desktop:col-start-2 max-desktop:row-span-3 max-desktop:row-start-1"
        />
      </summary>
      <div className="space-y-3 bg-(--surface-sunken) px-4 py-3">
        {entry.changes && <PermissionChanges changes={entry.changes} />}
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 font-mono text-[12px] leading-normal">
          {fields
            .filter(([, v]) => v !== null)
            .map(([key, value]) => (
              <div className="contents" key={key}>
                <dt className="text-(--text-tertiary)">
                  {signIn && (key === 'ipAddress' || key === 'method' || key === 'authenticatedAt') ? t(key) : key}
                </dt>
                <dd className="break-all text-(--text-primary) select-all">{String(value)}</dd>
              </div>
            ))}
        </dl>
        {actorUserId && (
          <Button variant="secondary" size="xs" onClick={() => byActor(actorUserId)}>
            {t('byActor')}
          </Button>
        )}
      </div>
    </details>
  )
}

function actorOptions(members: MemberDto[]) {
  const choices = new Map<string, FilterOption>()
  for (const member of [...members].sort(
    (a, b) =>
      Number(b.isCurrentUser) - Number(a.isCurrentUser) || memberDisplayName(a).localeCompare(memberDisplayName(b))
  )) {
    const { userId, picture, email } = member
    const label = member.name || email ? memberDisplayName(member) : userId
    choices.set(userId, {
      v: userId,
      label,
      description: email ?? (member.name ? userId : undefined),
      face: <Avatar src={picture} initials={initialsFrom(label)} size={20} fontSize={8.5} />
    })
  }
  return choices
}

export function AuditLogs({
  orgId,
  members,
  membersError
}: {
  orgId: string
  members: MemberDto[]
  membersError?: string
}) {
  const t = useTranslations('Settings.audit')
  const kindLabel = useKindLabel()
  const [filter, setFilter] = useState<AuditFilter>(defaultFilter)
  const [cursors, setCursors] = useState<string[]>([])
  const [page, setPage] = useState<AuditPage>()
  const [kinds, setKinds] = useState<string[]>([])
  const [failed, setFailed] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const download = useRef<AbortController | null>(null)
  const invalid = Boolean(filter.from && filter.to && filter.from > filter.to)
  const before = cursors.at(-1)
  const people = useMemo(() => actorOptions(members), [members])
  const actors = filter.actor ?? []
  // The detail shortcut can select a former member whose ID is all the event retains.
  const options = [...people.values(), ...actors.filter((id) => !people.has(id)).map((id) => ({ v: id, label: id }))]
  const names = actors.map((id) => people.get(id)?.label ?? id)
  const allActors = { v: '', label: t('allActors'), face: <Icon name="users" size={15} color="var(--text-tertiary)" /> }
  function toggleActor(id: string) {
    const next = !id ? [] : actors.includes(id) ? actors.filter((v) => v !== id) : [...actors, id]
    update({ ...filter, actor: next.length ? next : undefined })
  }
  const selected = filter.kind ?? kinds.filter((kind) => !filter.excludeKind?.includes(kind))
  const defaults = kinds.filter((kind) => !defaultExcluded.includes(kind))
  const isDefault = selected.length === defaults.length && defaults.every((kind) => selected.includes(kind))
  const filtered = filter.actor || filter.from || filter.to || filter.q || !isDefault
  const typeLabel = !kinds.length
    ? t('type')
    : selected.length === kinds.length
      ? t('all')
      : selected.length === 1
        ? kindLabel(selected[0]!)
        : t('selected', { count: selected.length, total: kinds.length })
  function selectKinds(values: string[]) {
    const excluded = kinds.filter((kind) => !values.includes(kind))
    // Keep requests short for both a narrow selection and the default, nearly full set.
    const include = values.length > 0 && values.length <= excluded.length
    update({ ...filter, kind: include ? values : undefined, excludeKind: include ? undefined : excluded })
  }
  function update(filters: AuditFilter) {
    setPage(undefined)
    setCursors([])
    setFilter(filters)
  }
  useEffect(() => {
    if (invalid) return
    const request = new AbortController()
    setFailed(false)
    setExportError('')
    const timer = setTimeout(
      () => {
        fetchAuditLogs(orgId, filter, before, request.signal)
          .then((data) => {
            if (request.signal.aborted) return
            setPage(data)
            setKinds(data.kinds)
          })
          .catch(() => {
            if (!request.signal.aborted) setFailed(true)
          })
      },
      filter.q ? 250 : 0
    )
    return () => {
      clearTimeout(timer)
      request.abort()
      download.current?.abort()
    }
  }, [orgId, filter, before, invalid])

  async function exportLogs() {
    const task = new AbortController()
    download.current = task
    setExporting(true)
    setExportError('')
    try {
      const chunks: string[] = []
      let cursor: string | undefined
      let count = 0
      do {
        const result = await fetchAuditLogs(orgId, filter, cursor, task.signal, 250)
        if (task.signal.aborted) return
        count += result.items.length
        if (count > maxDownload || (count === maxDownload && result.next)) {
          setExportError(t('narrow', { count: maxDownload }))
          return
        }
        chunks.push(...result.items.map((row) => JSON.stringify(row) + '\n'))
        cursor = result.next ?? undefined
      } while (cursor)
      saveBlob(
        new Blob(chunks, { type: 'application/x-ndjson' }),
        'audit-' + new Date().toISOString().slice(0, 10) + '.jsonl'
      )
    } catch {
      if (!task.signal.aborted) setExportError(t('exportError'))
    } finally {
      download.current = null
      setExporting(false)
    }
  }

  return (
    <section className="card mt-[18px]" id="audit-logs">
      <div className="cardhead flex-wrap justify-between gap-3">
        <span className="cardtitle">{t('title')}</span>
        <div className="flex gap-2">
          <Button
            variant="secondary"
            size="xs"
            ariaLabel={t('refresh')}
            title={t('refresh')}
            onClick={() => update({ ...filter })}
            disabled={exporting || invalid}
          >
            <Icon name="refresh-cw" size={14} />
          </Button>
          {exporting ? (
            <Button variant="secondary" size="xs" onClick={() => download.current?.abort()}>
              {t('cancel')}
            </Button>
          ) : (
            <Button size="xs" variant="secondary" onClick={exportLogs} disabled={invalid || !page?.items.length}>
              <Icon name="download" size={14} />
              {t('export')}
            </Button>
          )}
        </div>
      </div>
      <div className="space-y-3 border-b border-(--border-subtle) px-4 py-3">
        <p className={muted}>{t('scope')}</p>
        <div className="flex flex-wrap gap-3">
          <Field label={t('search')} className="min-w-0 flex-auto max-desktop:basis-full desktop:basis-[190px]">
            {(props) => (
              <input
                {...props}
                type="search"
                className="inp min-w-0"
                maxLength={128}
                placeholder={t('placeholder')}
                value={filter.q ?? ''}
                onChange={(e) => update({ ...filter, q: e.target.value })}
              />
            )}
          </Field>
          <Field label={t('type')} className="min-w-0 flex-auto max-desktop:basis-full desktop:basis-[166px]">
            {(props) => (
              <FilterMultiSelect
                id={props.id}
                buttonClassName="h-9 w-full"
                values={selected}
                allowEmpty
                options={kinds.map((kind) => ({ v: kind, label: kindLabel(kind) }))}
                label={typeLabel}
                ariaLabel={t('type')}
                face={<Icon name="layers" size={15} color="var(--text-tertiary)" />}
                searchPlaceholder={t('findType')}
                onToggle={(kind) =>
                  selectKinds(
                    selected.includes(kind) ? selected.filter((value) => value !== kind) : [...selected, kind]
                  )
                }
                actions={
                  <div className="mb-1 border-b border-(--border-subtle) pb-1">
                    <div className="flex items-center justify-between gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={selected.length === kinds.length}
                        onClick={() => selectKinds(kinds)}
                      >
                        {t('selectAll')}
                      </Button>
                      <Button size="xs" variant="ghost" disabled={!selected.length} onClick={() => selectKinds([])}>
                        {t('selectNone')}
                      </Button>
                      <Button size="xs" variant="ghost" disabled={isDefault} onClick={() => selectKinds(defaults)}>
                        {t('defaults')}
                      </Button>
                    </div>
                    <p className={muted + ' px-2 py-1'}>{t('defaultHint')}</p>
                  </div>
                }
              />
            )}
          </Field>
          <Field label={t('actor')} className="min-w-0 flex-auto max-desktop:basis-full desktop:basis-[152px]">
            {({ id }) => (
              <FilterMultiSelect
                id={id}
                buttonClassName="h-9 w-full"
                values={actors.length ? actors : ['']}
                allowEmpty
                options={[allActors, ...options]}
                label={actors.length > 1 ? t('actorCount', { count: actors.length }) : (names[0] ?? allActors.label)}
                ariaLabel={t('actor')}
                face={actors.length === 1 ? (people.get(actors[0]!)?.face ?? allActors.face) : allActors.face}
                searchPlaceholder={t('findActor')}
                onToggle={toggleActor}
              />
            )}
          </Field>
          <div className="grid min-w-0 flex-[1_1_304px] grid-cols-[repeat(auto-fit,minmax(min(142px,100%),1fr))] gap-3">
            <Field label={t('from')} className="min-w-0">
              {(props) => (
                <input
                  {...props}
                  type="date"
                  className="inp min-w-0"
                  value={filter.from ?? ''}
                  onChange={(e) => update({ ...filter, from: e.target.value })}
                />
              )}
            </Field>
            <Field label={t('to')} error={invalid ? t('invalid') : undefined} className="min-w-0">
              {(props) => (
                <input
                  {...props}
                  type="date"
                  className="inp min-w-0"
                  value={filter.to ?? ''}
                  onChange={(e) => update({ ...filter, to: e.target.value })}
                />
              )}
            </Field>
          </div>
        </div>
        {filtered && (
          <div className="flex items-center gap-2">
            {filter.actor && (
              <span className={muted + ' truncate'}>{t('actorFilter', { actor: names.join(', ') })}</span>
            )}
            <Button variant="ghost" size="xs" onClick={() => update(defaultFilter)}>
              {t('clear')}
            </Button>
          </div>
        )}
        {membersError && (
          <p role="alert" className="text-sm text-(--status-error)">
            {membersError}
          </p>
        )}
        {exportError && (
          <div role="alert" className="text-sm text-(--status-error)">
            {exportError}
          </div>
        )}
      </div>
      {!invalid &&
        (failed ? (
          <p role="alert" className="px-4 py-6 text-sm text-(--status-error)">
            {t('loadError')}
          </p>
        ) : !page?.items.length ? (
          <p role="status" className={muted + ' px-4 py-9 text-center'}>
            {page ? t('empty') : t('loading')}
          </p>
        ) : (
          <div>
            {page.items.map((entry) => (
              <EventRow key={entry.id} entry={entry} byActor={(actor) => update({ ...filter, actor: [actor] })} />
            ))}
          </div>
        ))}
      {page && (page.next || before) && (
        <footer className="flex items-center justify-between border-t border-(--border-subtle) px-4 py-3">
          <Button
            variant="secondary"
            size="xs"
            disabled={!before || exporting}
            onClick={() => {
              setPage(undefined)
              setCursors(cursors.slice(0, -1))
            }}
          >
            {t('previous')}
          </Button>
          <span className={muted}>{t('page', { page: cursors.length + 1 })}</span>
          <Button
            variant="secondary"
            size="xs"
            disabled={!page.next || exporting}
            onClick={() => {
              setPage(undefined)
              setCursors([...cursors, page.next!])
            }}
          >
            {t('next')}
          </Button>
        </footer>
      )}
    </section>
  )
}
