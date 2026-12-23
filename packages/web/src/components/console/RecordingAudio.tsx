'use client'

// A meeting recording's player (google-meeting-service.md §8.4), shared by the recording page and the panel beside the notes: fresh URLs, and one span at a time.
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { fetchMeetingRecording, type MeetingRecordingDto } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

/** Read again this long before the URLs expire, so a page left open keeps playing. */
const RENEW_BEFORE_MS = 60_000
/** How often a recording still being prepared is asked for. */
const PREPARING_EVERY_MS = 15_000
/** How often a playing span is checked for its end; `timeupdate` alone comes about four times a second. */
const SPAN_CHECK_MS = 40
/** Playback this far outside its span was moved there by hand, so it plays on. */
const SPAN_SLACK_SEC = 0.5

/** A meeting's recording with URLs signed now, read again before they lapse and while the recording is being prepared. */
export function useMeetingRecording(meetingId: string | undefined) {
  const { activeOrg } = useOrgs()
  const read = useSWR(
    meetingId ? consoleKeys.meetingRecording(activeOrg?.id, meetingId) : null,
    ([, orgId, , id]: readonly [string, string, string, string]) => fetchMeetingRecording(id, orgId),
    {
      revalidateOnFocus: false,
      shouldRetryOnError: false,
      refreshInterval: (latest) => (latest?.preparing ? PREPARING_EVERY_MS : 0)
    }
  )
  const { data, mutate } = read
  const expiresAt = data?.files?.[0]?.expiresAt
  useEffect(() => {
    if (!expiresAt) return
    const wait = Math.max(5_000, Date.parse(expiresAt) - Date.now() - RENEW_BEFORE_MS)
    const timer = setTimeout(() => void mutate(), wait)
    return () => clearTimeout(timer)
  }, [expiresAt, mutate])
  return read
}

/** The part's URL in a fresh read, for `onRenew`. */
export const renewedUrl = async (
  read: Promise<MeetingRecordingDto | undefined> | void,
  part: number
): Promise<string | undefined> => (await read)?.files.find((file) => file.part === part)?.url

export interface RecordingHandle {
  /** Plays from `from` and stops at `to`, in seconds of this file. */
  playSpan(from: number, to: number): void
  /** Goes on with a paused span. */
  resumeSpan(): void
  pause(): void
}

/** Keeps the playing source while renewals arrive; switches when paused or when the old URL fails, at the same position. */
export function RecordingAudio({
  url,
  onRenew,
  onSpan,
  label,
  ref
}: {
  url: string
  /** Reads the recording again; its new URL, or nothing when the read failed. */
  onRenew: () => Promise<string | undefined>
  /** The span given to `playSpan` plays, is paused, or is over: at its end, by the player's own play, or by a failure. */
  onSpan?: (state: 'playing' | 'paused' | 'over') => void
  label?: string
  ref?: Ref<RecordingHandle>
}) {
  const t = useTranslations('MeetingRecording')
  const audio = useRef<HTMLAudioElement>(null)
  const [src, setSrc] = useState(url)
  const [failed, setFailed] = useState(false)
  const latest = useRef(url)
  // Where the next load starts.
  const resume = useRef<{ at: number; play: boolean } | null>(null)
  const span = useRef<{ from: number; to: number } | null>(null)
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  // The next `play` event comes from this component, not from the player's own button.
  const own = useRef(false)
  // A fresh URL was asked for since the file last loaded, so another failure is the file's.
  const renewed = useRef(false)
  const renewing = useRef(false)

  useEffect(() => {
    latest.current = url
  }, [url])

  const remember = () => {
    const el = audio.current
    if (el && !resume.current && (el.currentTime > 0 || !el.paused))
      resume.current = { at: el.currentTime, play: !el.paused }
  }
  const switchTo = (next: string) => {
    remember()
    setSrc(next)
  }
  // A renewed URL replaces an idle or paused source at once; a playing one keeps its stream until it pauses or fails.
  useEffect(() => {
    const el = audio.current
    if (url !== src && (!el || el.paused)) switchTo(url)
  }, [url, src])

  const start = () => {
    const el = audio.current
    if (!el) return
    if (el.paused) own.current = true
    void el.play().catch(() => undefined)
  }
  // A new source loads only once it is played, since nothing is preloaded.
  useEffect(() => {
    if (resume.current?.play) start()
  }, [src])

  const stopTimer = () => clearInterval(timer.current)
  useEffect(() => () => clearInterval(timer.current), [])
  const endSpan = () => {
    stopTimer()
    if (!span.current) return
    span.current = null
    onSpan?.('over')
  }
  const checkSpan = () => {
    const el = audio.current
    const now = span.current
    if (!el || !now || resume.current || el.seeking || el.readyState === 0 || el.currentTime < now.to) return
    const moved = el.currentTime > now.to + SPAN_SLACK_SEC
    endSpan()
    if (!moved) el.pause()
  }
  const watchSpan = () => {
    stopTimer()
    timer.current = setInterval(checkSpan, SPAN_CHECK_MS)
    onSpan?.('playing')
  }

  useImperativeHandle(ref, () => ({
    playSpan(from, to) {
      const el = audio.current
      if (!el) return
      span.current = { from, to }
      resume.current = el.readyState === 0 ? { at: from, play: true } : null
      el.currentTime = from
      watchSpan()
      // After a failure the fresh URL starts it.
      if (failed) retry()
      else start()
    },
    resumeSpan() {
      if (!span.current) return
      if (resume.current) resume.current.play = true
      watchSpan()
      start()
    },
    pause() {
      if (resume.current) resume.current.play = false
      audio.current?.pause()
      // A file being fetched again is already paused, so no event says so.
      if (!span.current) return
      stopTimer()
      onSpan?.('paused')
    }
  }))

  const renew = async () => {
    renewed.current = true
    renewing.current = true
    const next = await onRenew().catch(() => undefined)
    renewing.current = false
    if (next && next !== src) {
      latest.current = next
      return switchTo(next)
    }
    resume.current = null
    setFailed(true)
    endSpan()
  }
  const retry = () => {
    setFailed(false)
    void renew()
  }

  return (
    <>
      <audio
        ref={audio}
        className={failed ? 'hidden' : 'w-full'}
        controls
        preload="none"
        aria-label={label}
        src={src}
        onPlay={() => {
          if (own.current) own.current = false
          else endSpan()
        }}
        onPause={(event) => {
          // A browser pauses a file that failed; its renewal goes on from there.
          if (event.currentTarget.error) return
          stopTimer()
          if (span.current) onSpan?.('paused')
          if (latest.current !== src) switchTo(latest.current)
        }}
        onTimeUpdate={checkSpan}
        onSeeked={(event) => {
          if (span.current && event.currentTarget.currentTime < span.current.from - SPAN_SLACK_SEC) endSpan()
        }}
        onEnded={endSpan}
        onLoadedMetadata={(event) => {
          renewed.current = false
          const at = resume.current
          resume.current = null
          if (!at) return
          event.currentTarget.currentTime = at.at
          if (at.play) start()
        }}
        onError={() => {
          // A failed load on an old URL takes the renewed one; on the newest it asks for a fresh read, once.
          if (renewing.current) return
          remember()
          if (latest.current !== src) switchTo(latest.current)
          else if (!renewed.current) void renew()
          else {
            resume.current = null
            setFailed(true)
            endSpan()
          }
        }}
      />
      {failed ? (
        <div role="alert" className="flex items-center gap-2 font-sans text-[13px] text-(--status-error)">
          {t('playFailed')}
          <button type="button" className="lnk text-[13px]" onClick={retry}>
            {t('retry')}
          </button>
        </div>
      ) : null}
    </>
  )
}
