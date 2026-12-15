'use client'

// A meeting's transcript beside its notes (meeting-notetaker.md §6), for whoever can view them: read live a page at a time, newest first.
import useSWRInfinite from 'swr/infinite'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { LoadingState } from '@/components/marks'
import { ApiError, listNotesSourceTranscript, type NotesTranscriptPageDto } from '@/lib/api'
import { NOTES_SOURCE_PAGE_SIZE, transcriptTimeline, type TranscriptItem } from '@/lib/notes'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useEarlierPages } from './NotesSource'

type Page = NotesTranscriptPageDto & { cursor: string }

/** The transcript read for one meeting's notes; `hidden` once the CP says the viewer may not read it (404). */
export function useNotesTranscript(artifactId: string, enabled: boolean) {
  const { activeOrg } = useOrgs()
  const read = useSWRInfinite<Page>(
    (_index, previous: Page | null) =>
      !enabled || (previous && (!previous.nextCursor || previous.nextCursor === previous.cursor))
        ? null
        : consoleKeys.notesTranscript(activeOrg?.id, artifactId, previous?.nextCursor ?? ''),
    async ([, orgId, , id, cursor]: readonly [string, string, string, string, string]) => ({
      ...(await listNotesSourceTranscript(id, { orgId, limit: NOTES_SOURCE_PAGE_SIZE, ...(cursor ? { cursor } : {}) })),
      cursor
    }),
    {
      revalidateFirstPage: false,
      revalidateOnFocus: false,
      shouldRetryOnError: (err) => !(err instanceof ApiError && (err.status === 404 || err.status === 503))
    }
  )
  const hidden = !enabled || (read.error instanceof ApiError && read.error.status === 404 && !read.data?.length)
  return { ...read, hidden }
}

export type NotesTranscriptRead = ReturnType<typeof useNotesTranscript>

export function NotesTranscript({ read }: { read: NotesTranscriptRead }) {
  const t = useTranslations('Notes.transcript')
  const pages = read.data ?? []
  const items = transcriptTimeline(pages)
  const { more, loadingEarlier, scroller, loadEarlier } = useEarlierPages(read)

  let body
  if (read.isLoading && pages.length === 0) body = <LoadingState size={22} padding={28} />
  else if (pages.length === 0 && read.error !== undefined)
    body = (
      <div
        data-notes-transcript-state="unavailable"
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
  // A page of silence alone still offers the earlier pages.
  else if (items.length === 0 && !more && !loadingEarlier)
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
        {items.map((item) => (
          <Item key={item.type === 'turn' ? `t:${item.segments[0]!.seq}` : `g:${item.from}`} item={item} />
        ))}
      </div>
    )

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={t('title')} data-notes-transcript="">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        {body}
      </div>
    </section>
  )
}

function Item({ item }: { item: TranscriptItem }) {
  const t = useTranslations('Notes.transcript')
  const format = useFormatter()
  if (item.type === 'gap')
    return (
      <div className="flex justify-center" data-notes-transcript-gap="">
        <span className="badge bg-(--surface-active) text-(--text-secondary)">
          {t('notTranscribed', {
            range: format.dateTimeRange(new Date(item.from), new Date(item.to), {
              hour: '2-digit',
              minute: '2-digit'
            })
          })}
        </span>
      </div>
    )
  const at = new Date(item.at)
  return (
    <div className="min-w-0" data-notes-turn="">
      <div className="flex items-center gap-[6px] font-sans text-[12px] leading-normal text-(--text-tertiary)">
        <span
          className={
            item.speaker ? 'min-w-0 truncate font-medium text-(--text-primary)' : 'min-w-0 truncate font-medium italic'
          }
        >
          {item.speaker ?? t('unknownSpeaker')}
        </span>
        <time dateTime={at.toISOString()} title={at.toLocaleString()} className="flex-none">
          {format.dateTime(at, { hour: '2-digit', minute: '2-digit' })}
        </time>
      </div>
      {item.segments.map((segment) => (
        <p
          key={segment.seq}
          data-transcript-segment={segment.seq}
          className="m-0 mt-[2px] whitespace-pre-wrap break-words font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-primary)"
        >
          {segment.text}
        </p>
      ))}
    </div>
  )
}
