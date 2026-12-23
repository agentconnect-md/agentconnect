'use client'

// The notes' source conversation (notes.md §7.3), for whoever can view the notes: read live a page at a time, newest first.
import { useLayoutEffect, useRef } from 'react'
import useSWRInfinite from 'swr/infinite'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { LoadingState } from '@/components/marks'
import { EditableTitle, type TitleRename } from '@/components/console/EditableTitle'
import {
  ApiError,
  PERSON_REMARK_NAME_MAX,
  deletePersonRemark,
  listNotesSourceMessages,
  setPersonRemark,
  type NotesSourceMessageDto,
  type NotesSourcePageDto
} from '@/lib/api'
import { NOTES_SOURCE_PAGE_SIZE, sourceTimeline, type SourceItem } from '@/lib/notes'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { NotesSourceMedia } from './NotesSourceMedia'

type Page = NotesSourcePageDto & { cursor: string }

/** The source read for one notes artifact; `hidden` once the CP says the viewer may not read it (404). */
export function useNotesSource(artifactId: string, enabled: boolean) {
  const { activeOrg } = useOrgs()
  const read = useSWRInfinite<Page>(
    (_index, previous: Page | null) =>
      !enabled || (previous && (!previous.nextCursor || previous.nextCursor === previous.cursor))
        ? null
        : consoleKeys.notesSource(activeOrg?.id, artifactId, previous?.nextCursor ?? ''),
    async ([, orgId, , id, cursor]: readonly [string, string, string, string, string]) => ({
      ...(await listNotesSourceMessages(id, { orgId, limit: NOTES_SOURCE_PAGE_SIZE, ...(cursor ? { cursor } : {}) })),
      cursor
    }),
    {
      revalidateFirstPage: false,
      revalidateOnFocus: false,
      shouldRetryOnError: (err) => !(err instanceof ApiError && (err.status === 404 || err.status === 503))
    }
  )
  const hidden = !enabled || (read.error instanceof ApiError && read.error.status === 404 && !read.data?.length)
  return { ...read, hidden, artifactId }
}

export type NotesSourceRead = ReturnType<typeof useNotesSource>

type EarlierPagesRead = {
  data?: readonly { nextCursor?: string; cursor: string }[]
  size: number
  setSize: (size: number) => unknown
  error?: unknown
}

/** Opens a newest-first read at its newest item, and keeps what was on screen in place when an earlier page arrives. */
export function useEarlierPages(read: EarlierPagesRead) {
  const count = read.data?.length ?? 0
  const last = read.data?.at(-1)
  const more = Boolean(last?.nextCursor && last.nextCursor !== last.cursor)
  const loadingEarlier = read.size > count && !read.error
  const scroller = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ pages: number; fromBottom: number } | null>(null)

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const kept = anchor.current
    if (!kept) el.scrollTop = el.scrollHeight
    else if (kept.pages !== count) el.scrollTop = el.scrollHeight - kept.fromBottom
    anchor.current = { pages: count, fromBottom: el.scrollHeight - el.scrollTop }
  }, [count])

  const loadEarlier = () => {
    const el = scroller.current
    if (el) anchor.current = { pages: count, fromBottom: el.scrollHeight - el.scrollTop }
    void read.setSize(read.size + 1)
  }
  return { more, loadingEarlier, scroller, loadEarlier }
}

/** Saves a sender's remark, or clears it for `''`; present for an organization owner only. */
type SaveRemark = (personId: string, name: string) => Promise<void>

/** A message with its sender's remark set to `name`, or cleared for `''`. */
function withRemark(m: NotesSourceMessageDto, name: string): NotesSourceMessageDto {
  const { remark: _cleared, ...rest } = m
  return name ? { ...rest, remark: name } : rest
}

export function NotesSource({ read }: { read: NotesSourceRead }) {
  const t = useTranslations('Notes.source')
  const { activeOrg } = useOrgs()
  const pages = read.data ?? []
  const first = pages[0]
  // The Control Plane's rows are the remark's source, so the saved one shows at once without reading the archive again.
  const saveRemark: SaveRemark | undefined = first?.canEditRemarks
    ? async (personId, name) => {
        if (name) await setPersonRemark(first.platform, personId, name, activeOrg?.id)
        else await deletePersonRemark(first.platform, personId, activeOrg?.id)
        await read.mutate(
          (current) =>
            current?.map((page) => ({
              ...page,
              messages: page.messages.map((m) =>
                m.senderId === personId && m.senderKind !== 'bot' ? withRemark(m, name) : m
              )
            })),
          { revalidate: false }
        )
      }
    : undefined
  const days = sourceTimeline(pages)
  const { more, loadingEarlier, scroller, loadEarlier } = useEarlierPages(read)

  let body
  if (read.isLoading && pages.length === 0) body = <LoadingState size={22} padding={28} />
  else if (pages.length === 0 && read.error !== undefined)
    body = (
      <div
        data-notes-source-state="unavailable"
        className="flex flex-col items-center gap-3 px-6 py-[44px] text-center"
        role="alert"
      >
        <Icon name="cloud-off" size={22} color="var(--text-tertiary)" />
        <div className="font-sans text-[14px] font-semibold leading-normal">{t('unavailable')}</div>
        <Button variant="secondary" size="sm" onClick={() => void read.mutate()}>
          {t('retry')}
        </Button>
      </div>
    )
  else if (days.length === 0)
    body = <div className="px-6 py-[44px] text-center font-sans text-[13px] text-(--text-tertiary)">{t('empty')}</div>
  else
    body = (
      <div className="flex flex-col gap-3 px-4 py-3">
        {more || loadingEarlier ? (
          <div className="flex justify-center">
            <Button variant="secondary" size="sm" disabled={loadingEarlier} onClick={loadEarlier}>
              {loadingEarlier ? t('loadingEarlier') : t('loadEarlier')}
            </Button>
          </div>
        ) : null}
        {read.error !== undefined && (
          <div
            role="alert"
            className="flex items-center justify-center gap-2 font-sans text-[12px] text-(--status-error)"
          >
            {t('unavailable')}
            <button type="button" className="lnk text-[12px]" onClick={() => void read.mutate()}>
              {t('retry')}
            </button>
          </div>
        )}
        {days.map((day) => (
          <div key={day.day} className="flex flex-col gap-3" data-notes-day={day.day}>
            <DaySeparator day={day.day} />
            {day.items.map((item) => (
              <Item
                key={item.type === 'message' ? `m:${item.message.id}` : `g:${item.from}`}
                item={item}
                artifactId={read.artifactId}
                saveRemark={saveRemark}
              />
            ))}
          </div>
        ))}
      </div>
    )

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={t('title')} data-notes-source="">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        {body}
      </div>
    </section>
  )
}

export function DaySeparator({ day }: { day: string }) {
  const format = useFormatter()
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  return (
    <div className="flex items-center gap-3 font-sans text-[11.5px] font-medium leading-normal text-(--text-tertiary)">
      <span className="h-px flex-1 bg-(--border-subtle)" />
      {format.dateTime(new Date(y, m - 1, d), { weekday: 'short', month: 'short', day: 'numeric' })}
      <span className="h-px flex-1 bg-(--border-subtle)" />
    </div>
  )
}

function Item({ item, artifactId, saveRemark }: { item: SourceItem; artifactId: string; saveRemark?: SaveRemark }) {
  const t = useTranslations('Notes.source')
  const format = useFormatter()
  if (item.type === 'gap')
    return (
      <div className="flex justify-center" data-notes-gap="">
        <span className="badge bg-(--surface-active) text-(--text-secondary)">
          {t('notArchived', {
            range: format.dateTimeRange(new Date(item.from), new Date(item.to), {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit'
            })
          })}
        </span>
      </div>
    )
  return <Message message={item.message} artifactId={artifactId} saveRemark={saveRemark} />
}

// The kinds an archive names besides text; any other reads as `other`.
const NAMED_KINDS = ['image', 'file', 'voice'] as const

// The sender line's name and its in-place remark input, sized to the line.
const SENDER_NAME = 'm-0 min-w-0 truncate font-medium text-(--text-primary)'
const SENDER_INPUT =
  '-my-[2px] w-[200px] min-w-0 max-w-full rounded-[5px] border-[1.5px] bg-(--surface-card) px-[4px] py-0 font-sans text-[12px] font-medium leading-normal text-(--text-primary) shadow-(--focus-shadow) outline-none'

function Message({
  message,
  artifactId,
  saveRemark
}: {
  message: NotesSourceMessageDto
  artifactId: string
  saveRemark?: SaveRemark
}) {
  const t = useTranslations('Notes.source')
  const format = useFormatter()
  const at = new Date(message.ts)
  // An outside contact the archive has no name for reads as one, with the end of their id to tell two apart.
  const unnamedOutside = message.senderKind === 'outside' && !message.senderName
  const platformName = unnamedOutside
    ? t('outsideUnnamed', { tag: message.senderId.slice(-4) })
    : message.senderName || message.senderId
  // A remark replaces the name; hovering it shows the platform's name, or the whole id without one.
  const hint = message.remark ? message.senderName || message.senderId : unnamedOutside ? message.senderId : undefined
  const rename: TitleRename | undefined =
    saveRemark && message.senderKind !== 'bot'
      ? {
          onSave: (next) => saveRemark(message.senderId, next),
          maxLength: PERSON_REMARK_NAME_MAX,
          allowEmpty: true,
          refusal: (e) =>
            e instanceof ApiError && (e.status === 403 || e.status === 404) ? t('remark.forbidden') : t('remark.failed')
        }
      : undefined
  const kind = NAMED_KINDS.find((k) => k === message.kind) ?? 'other'
  return (
    <div data-notes-message={message.id} className="min-w-0">
      <div className="flex items-center gap-[6px] font-sans text-[12px] leading-normal text-(--text-tertiary)">
        <EditableTitle
          value={message.remark ?? platformName}
          rename={rename}
          as="span"
          hint={hint}
          className="-my-1 min-w-0"
          titleClassName={SENDER_NAME}
          inputClassName={SENDER_INPUT}
        />
        {message.senderKind === 'outside' && (!unnamedOutside || message.remark) && (
          <span className="badge bg-(--surface-active) text-(--text-secondary)">{t('outside')}</span>
        )}
        {message.senderKind === 'bot' && (
          <span className="badge bg-(--surface-active) text-(--text-secondary)">{t('bot')}</span>
        )}
        <time dateTime={message.ts} title={at.toLocaleString()} className="flex-none">
          {format.dateTime(at, { hour: '2-digit', minute: '2-digit' })}
        </time>
      </div>
      {message.kind === 'text' ? (
        <p className="m-0 mt-[2px] whitespace-pre-wrap break-words font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-primary)">
          {message.text}
        </p>
      ) : message.media && kind !== 'other' ? (
        <NotesSourceMedia artifactId={artifactId} message={message} kindLabel={t(`kinds.${kind}`)} />
      ) : (
        <span className="badge mt-1 bg-(--surface-active) text-(--text-secondary)">{t(`kinds.${kind}`)}</span>
      )}
    </div>
  )
}
