'use client'

// A meeting's transcript beside its notes (google-meeting-service.md §8.4): the meeting service's whole file, or a first-build meeting's pages read through its daemon.
import { memo, useLayoutEffect, useMemo, useRef } from 'react'
import useSWR from 'swr'
import useSWRInfinite from 'swr/infinite'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { LoadingState } from '@/components/marks'
import {
  ApiError,
  fetchMeetingTranscript,
  listNotesSourceTranscript,
  type NotesTranscriptPageDto,
  type NotesTranscriptSegmentDto
} from '@/lib/api'
import {
  NOTES_SOURCE_PAGE_SIZE,
  recordingSpan,
  saidWhileOff,
  transcriptFilePage,
  transcriptTimeline,
  type TranscriptItem
} from '@/lib/notes'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useLiveTranscript } from './live-transcript'
import type { NotesRecordingRead } from './NotesRecording'
import { DaySeparator, useEarlierPages } from './NotesSource'

type Page = NotesTranscriptPageDto & { cursor: string }

/** Within this of the end, the reader follows the newest line. */
const AT_END_PX = 48

const refusedAs = (error: unknown, status: number) => error instanceof ApiError && error.status === status

/** The transcript read for one meeting's notes; `hidden` once the CP says the viewer may not read it (404). */
export function useNotesTranscript(artifactId: string, meetingId: string | undefined) {
  const { activeOrg } = useOrgs()
  const file = useSWR(
    meetingId ? consoleKeys.meetingTranscript(activeOrg?.id, meetingId) : null,
    ([, orgId, , id]: readonly [string, string, string, string]) => fetchMeetingTranscript(id, orgId),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const live = useLiveTranscript(file.data, file.mutate)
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
  return { file, live, read, paged: enabled, hidden }
}

export type NotesTranscriptRead = ReturnType<typeof useNotesTranscript>

export function NotesTranscript({
  transcript,
  recording
}: {
  transcript: NotesTranscriptRead
  recording?: NotesRecordingRead
}) {
  const t = useTranslations('Notes.transcript')
  const { file, live, read, paged, hidden } = transcript
  const { error, isLoading } = paged ? read : file
  const retry = () => void (paged ? read.mutate() : file.mutate())
  const pages = useMemo(
    () =>
      paged
        ? (read.data ?? [])
        : file.data
          ? [transcriptFilePage(live ? { startedAt: file.data.startedAt, segments: live.segments } : file.data)]
          : [],
    [paged, read.data, file.data, live]
  )
  const days = useMemo(() => transcriptTimeline(pages), [pages])
  // The recording's parts count on the clock that starts with the file's `startedAt`; a paged transcript has no recording here.
  const files = paged || live ? undefined : recording?.read.data?.files
  const clock = file.data ? Date.parse(file.data.startedAt) : 0
  const clip = recording?.clip?.playing ? recording.clip.seq : undefined
  const waits = recording?.clip?.part === recording?.loading
  const earlier = useEarlierPages(read)
  const { scroller, loadEarlier } = earlier
  // During the call the newest line stays in view, unless the reader went up to an earlier one.
  const growing = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const isLive = live !== undefined
  useLayoutEffect(() => {
    const el = growing.current
    if (isLive && el && atEnd.current) el.scrollTop = el.scrollHeight
  }, [isLive, days])
  const more = paged && earlier.more
  const loadingEarlier = paged && earlier.loadingEarlier

  let body
  if (hidden) body = <Empty text={t('empty')} />
  else if (isLoading && pages.length === 0) body = <LoadingState size={22} padding={28} />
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
  else if (days.length === 0 && !more && !loadingEarlier && !live?.stalled)
    body = <Empty text={live ? t('emptyLive') : t('empty')} />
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
        {live?.stalled && error === undefined ? (
          <div
            role="status"
            className="text-center font-sans text-[12px] text-(--status-paused)"
            data-notes-transcript-state="stalled"
          >
            {t('stalled')}
          </div>
        ) : null}
        {days.map((day) => (
          <div key={day.day} className="flex flex-col gap-3" data-notes-day={day.day}>
            <DaySeparator day={day.day} />
            {day.items.map((item) =>
              item.type === 'gap' ? (
                <Item key={`g:${item.from}`} item={item} />
              ) : (
                <Item
                  key={`s:${item.segment.seq}`}
                  item={item}
                  clock={clock}
                  playing={clip === item.segment.seq}
                  loading={waits && clip === item.segment.seq}
                  {...(files && held(recordingSpan, files, item.segment, clock) ? { onPlay: recording!.toggle } : {})}
                  silent={!!files && held(saidWhileOff, files, item.segment, clock)}
                />
              )
            )}
          </div>
        ))}
      </div>
    )

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={t('title')} data-notes-transcript="">
      {/* A whole file opens at the meeting's start; pages and a call in progress open at the newest. */}
      <div
        ref={paged ? scroller : growing}
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={({ currentTarget: el }) => {
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX
        }}
      >
        {body}
      </div>
    </section>
  )
}

/** What `read` finds of this segment in the recording: a chat message, or anything else that takes no time, was not said. */
function held(
  read: typeof recordingSpan | typeof saidWhileOff,
  files: Parameters<typeof recordingSpan>[0],
  segment: NotesTranscriptSegmentDto,
  clock: number
): boolean {
  const [from, to] = [Date.parse(segment.at) - clock, Date.parse(segment.endAt) - clock]
  return !segment.chat && to > from && !!read(files, from, to)
}

const Empty = ({ text }: { text: string }) => (
  <div className="px-6 py-[44px] text-center font-sans text-[13px] text-(--text-tertiary)">{text}</div>
)

const Item = memo(function Item({
  item,
  clock = 0,
  playing = false,
  loading = false,
  silent = false,
  onPlay
}: {
  item: TranscriptItem
  clock?: number
  playing?: boolean
  /** It was asked to play and its sound has not arrived. */
  loading?: boolean
  /** It was said while audio was off. */
  silent?: boolean
  /** Plays or pauses this segment; absent where the recording has nothing of it. */
  onPlay?: NotesRecordingRead['toggle']
}) {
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
  const { seq, speaker, text, endAt, chat } = item.segment
  const time = format.dateTime(at, { hour: '2-digit', minute: '2-digit' })
  return (
    <div
      className={`-mx-2 min-w-0 rounded-sm px-2 py-1 ${playing ? 'bg-(--surface-active)' : ''}`}
      data-transcript-segment={seq}
      {...(playing ? { 'data-transcript-playing': '' } : {})}
    >
      <div className="flex items-center gap-[6px] font-sans text-[12px] leading-normal text-(--text-tertiary)">
        <span
          className={
            speaker ? 'min-w-0 truncate font-medium text-(--text-primary)' : 'min-w-0 truncate font-medium italic'
          }
        >
          {speaker ?? t('unknownSpeaker')}
        </span>
        <time dateTime={at.toISOString()} title={at.toLocaleString()} className="flex-none">
          {time}
        </time>
        {chat ? (
          <span className="flex flex-none items-center gap-1" data-transcript-chat="">
            <Icon name="message-square" size={12} />
            {t('chat')}
          </span>
        ) : null}
        {onPlay ? (
          <button
            type="button"
            className="-my-1 inline-flex h-6 w-6 flex-none cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-(--text-tertiary) hover:bg-(--surface-hover) hover:text-(--text-primary) max-desktop:h-9 max-desktop:w-9"
            aria-label={
              loading
                ? t('cancelSegment')
                : playing
                  ? t('pauseSegment')
                  : t('playSegment', { speaker: speaker ?? t('unknownSpeaker'), time })
            }
            onClick={() => onPlay(seq, item.at - clock, Date.parse(endAt) - clock)}
          >
            <Icon
              name={loading ? 'loader-circle' : playing ? 'pause' : 'play'}
              size={13}
              className={loading ? 'animate-spin' : undefined}
            />
          </button>
        ) : silent ? (
          <span className="flex flex-none items-center gap-1" data-transcript-no-audio="">
            <Icon name="volume-x" size={12} />
            {t('noAudio')}
          </span>
        ) : null}
      </div>
      <p className="m-0 mt-[2px] whitespace-pre-wrap break-words font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-primary)">
        {text}
      </p>
    </div>
  )
})
