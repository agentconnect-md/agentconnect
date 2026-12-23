'use client'

// A meeting's transcript beside its notes (google-meeting-service.md §8.4): the meeting service's whole file, or a first-build meeting's pages read through its daemon.
import useSWR from 'swr'
import useSWRInfinite from 'swr/infinite'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { LoadingState } from '@/components/marks'
import { ApiError, fetchMeetingTranscript, listNotesSourceTranscript, type NotesTranscriptPageDto } from '@/lib/api'
import { NOTES_SOURCE_PAGE_SIZE, transcriptFilePage, transcriptTimeline, type TranscriptItem } from '@/lib/notes'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { DaySeparator, useEarlierPages } from './NotesSource'

type Page = NotesTranscriptPageDto & { cursor: string }

const refusedAs = (error: unknown, status: number) => error instanceof ApiError && error.status === status

/** The transcript read for one meeting's notes; `hidden` once the CP says the viewer may not read it (404). */
export function useNotesTranscript(artifactId: string, meetingId: string | undefined) {
  const { activeOrg } = useOrgs()
  const file = useSWR(
    meetingId ? consoleKeys.meetingTranscript(activeOrg?.id, meetingId) : null,
    ([, orgId, , id]: readonly [string, string, string, string]) => fetchMeetingTranscript(id, orgId),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  // The meeting service holds none this member may read; the daemon still answers for a first-build meeting.
  const enabled = meetingId !== undefined && refusedAs(file.error, 404)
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
  const hidden = !meetingId || (enabled && refusedAs(read.error, 404) && !read.data?.length)
  return { file, read, paged: enabled, hidden }
}

export type NotesTranscriptRead = ReturnType<typeof useNotesTranscript>

export function NotesTranscript({ transcript }: { transcript: NotesTranscriptRead }) {
  const t = useTranslations('Notes.transcript')
  const { file, read, paged } = transcript
  const { error, isLoading } = paged ? read : file
  const retry = () => void (paged ? read.mutate() : file.mutate())
  const pages = paged ? (read.data ?? []) : file.data ? [transcriptFilePage(file.data)] : []
  const days = transcriptTimeline(pages)
  const earlier = useEarlierPages(read)
  const { scroller, loadEarlier } = earlier
  const more = paged && earlier.more
  const loadingEarlier = paged && earlier.loadingEarlier

  let body
  if (isLoading && pages.length === 0) body = <LoadingState size={22} padding={28} />
  else if (refusedAs(error, 410))
    body = (
      <div
        data-notes-transcript-state="expired"
        className="flex flex-col items-center gap-2 px-6 py-[44px] text-center font-sans leading-normal"
      >
        <div className="text-[14px] font-semibold">{t('expired')}</div>
        <div className="text-[13px] text-(--text-tertiary)">{t('expiredBody')}</div>
      </div>
    )
  else if (pages.length === 0 && error !== undefined)
    body = (
      <div
        data-notes-transcript-state="unavailable"
        className="flex flex-col items-center gap-3 px-6 py-[44px] text-center"
        role="alert"
      >
        <Icon name="cloud-off" size={22} color="var(--text-tertiary)" />
        <div className="font-sans text-[14px] font-semibold leading-normal">{t('unavailable')}</div>
        <Button variant="secondary" size="sm" onClick={retry}>
          {t('retry')}
        </Button>
      </div>
    )
  // A page of silence alone still offers the earlier pages.
  else if (days.length === 0 && !more && !loadingEarlier)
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
        {error !== undefined && (
          <div
            role="alert"
            className="flex items-center justify-center gap-2 font-sans text-[12px] text-(--status-error)"
          >
            {t('unavailable')}
            <button type="button" className="lnk text-[12px]" onClick={retry}>
              {t('retry')}
            </button>
          </div>
        )}
        {days.map((day) => (
          <div key={day.day} className="flex flex-col gap-3" data-notes-day={day.day}>
            <DaySeparator day={day.day} />
            {day.items.map((item) => (
              <Item key={item.type === 'segment' ? `s:${item.segment.seq}` : `g:${item.from}`} item={item} />
            ))}
          </div>
        ))}
      </div>
    )

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={t('title')} data-notes-transcript="">
      {/* A whole file opens at the meeting's start; pages open at the newest, as the archive does. */}
      <div ref={paged ? scroller : undefined} className="min-h-0 flex-1 overflow-y-auto">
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
  const { seq, speaker, text } = item.segment
  return (
    <div className="min-w-0" data-transcript-segment={seq}>
      <div className="flex items-center gap-[6px] font-sans text-[12px] leading-normal text-(--text-tertiary)">
        <span
          className={
            speaker ? 'min-w-0 truncate font-medium text-(--text-primary)' : 'min-w-0 truncate font-medium italic'
          }
        >
          {speaker ?? t('unknownSpeaker')}
        </span>
        <time dateTime={at.toISOString()} title={at.toLocaleString()} className="flex-none">
          {format.dateTime(at, { hour: '2-digit', minute: '2-digit' })}
        </time>
      </div>
      <p className="m-0 mt-[2px] whitespace-pre-wrap break-words font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-primary)">
        {text}
      </p>
    </div>
  )
}
