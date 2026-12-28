'use client'

// A meeting recording's player (google-meeting-service.md §8.4), shared by the recording page and the panel beside the notes: fresh URLs, and one span at a time.
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { fetchMeetingRecording } from '@/lib/api'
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
  const expiresAt = (data?.files?.[0] ?? data?.screens?.files[0])?.expiresAt
  useEffect(() => {
    if (!expiresAt) return
    const wait = Math.max(5_000, Date.parse(expiresAt) - Date.now() - RENEW_BEFORE_MS)
    const timer = setTimeout(() => void mutate(), wait)
    return () => clearTimeout(timer)
  }, [expiresAt, mutate])
  return read
}

/** How a part is listened to. */
export type Listening = Pick<HTMLAudioElement, 'playbackRate' | 'volume' | 'muted'>

export interface RecordingHandle {
  /** Plays from `from` and stops at `to`, in seconds of this file. */
  playSpan(from: number, to: number): void
  /** Goes on with a paused span. */
  resumeSpan(): void
  pause(): void
  /** Goes to a second of this file, out of any span; `as` is how the part before it was listened to. */
  seek(to: number, play: boolean, as?: Listening): void
  listening(): Listening | undefined
  playing(): boolean
  /** Asks for a fresh URL after a failure. */
  retry(): void
}

/** Says that a player waits for sound, beside its time, so nothing below it moves. */
export function SoundLoading({ on }: { on: boolean }) {
  const t = useTranslations('MeetingRecording')
  return (
    <span
      role="status"
      className="inline-flex min-w-0 items-center gap-1 overflow-hidden font-sans text-[12px] leading-normal text-(--text-tertiary)"
      {...(on ? { 'data-recording-loading': '' } : {})}
    >
      {on ? (
        <>
          <Icon name="loader-circle" size={13} className="flex-none animate-spin" />
          <span className="truncate">{t('loadingSound')}</span>
        </>
      ) : null}
    </span>
  )
}

/** Keeps the playing source while renewals arrive; switches when paused or when the old URL fails, at the same position. */
export function RecordingAudio({
  url,
  onRenew,
  onSpan,
  onLoading,
  onElement,
  failed,
  onFailed,
  label,
  ref
}: {
  url: string
  /** Reads the recording again; its new URL, or nothing when the read failed. */
  onRenew: () => Promise<string | undefined>
  /** The span given to `playSpan` plays, is paused, or is over: at its end, by the player's own play, or by a failure. */
  onSpan?: (state: 'playing' | 'paused' | 'over') => void
  /** Playing was asked for and its sound has not arrived; false once it plays, or when that was cancelled or failed. */
  onLoading: (loading: boolean) => void
  /** Takes the audio element, for what follows its position; must not change between renders. */
  onElement?: (audio: HTMLAudioElement | null) => void
  /** The file cannot be played; the caller says so and offers `retry`. */
  failed: boolean
  onFailed: (failed: boolean) => void
  label?: string
  ref?: Ref<RecordingHandle>
}) {
  const audio = useRef<HTMLAudioElement>(null)
  const attach = useCallback(
    (el: HTMLAudioElement | null) => {
      audio.current = el
      onElement?.(el)
    },
    [onElement]
  )
  const [src, setSrc] = useState(url)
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
  const loading = useRef(false)
  const refresh = () => {
    const el = audio.current
    const waits = !!el && !el.paused && !el.ended && !el.error && (el.seeking || el.readyState < 3)
    const next = waits || (renewing.current && !!resume.current?.play)
    if (next === loading.current) return
    loading.current = next
    onLoading(next)
  }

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
  // What was playing goes on from the new source.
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
      refresh()
    },
    resumeSpan() {
      if (!span.current) return
      if (resume.current) resume.current.play = true
      watchSpan()
      start()
      refresh()
    },
    pause() {
      if (resume.current) resume.current.play = false
      audio.current?.pause()
      refresh()
      // A file being fetched again is already paused, so no event says so.
      if (!span.current) return
      stopTimer()
      onSpan?.('paused')
    },
    seek(to, play, as) {
      const el = audio.current
      if (!el) return
      // A file fetched again starts with the default speed.
      if (as) Object.assign(el, as, { defaultPlaybackRate: as.playbackRate })
      endSpan()
      resume.current = el.readyState === 0 ? { at: to, play } : null
      el.currentTime = to
      if (play && failed) retry()
      else if (play) start()
      refresh()
    },
    listening: () => {
      const el = audio.current
      return el ? { playbackRate: el.playbackRate, volume: el.volume, muted: el.muted } : undefined
    },
    playing: () => !!audio.current && !audio.current.paused && !audio.current.ended,
    retry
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
    onFailed(true)
    endSpan()
    refresh()
  }
  const retry = () => {
    onFailed(false)
    void renew()
  }

  return (
    <audio
      ref={attach}
      className="hidden"
      // The file's two ends are read ahead, which saves the first play about a quarter of its wait.
      preload="metadata"
      aria-label={label}
      src={src}
      onPlay={() => {
        if (own.current) own.current = false
        else endSpan()
        refresh()
      }}
      onPlaying={refresh}
      onWaiting={refresh}
      onSeeking={refresh}
      onCanPlay={refresh}
      onPause={(event) => {
        // A browser pauses a file that failed; its renewal goes on from there.
        if (event.currentTarget.error) return
        // Stopped before the file had loaded, by the player's own button too.
        if (event.currentTarget.paused && resume.current) resume.current.play = false
        refresh()
        stopTimer()
        if (span.current) onSpan?.('paused')
        if (latest.current !== src) switchTo(latest.current)
      }}
      onTimeUpdate={checkSpan}
      onSeeked={(event) => {
        if (span.current && event.currentTarget.currentTime < span.current.from - SPAN_SLACK_SEC) endSpan()
        refresh()
      }}
      onEnded={() => {
        endSpan()
        refresh()
      }}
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
          onFailed(true)
          endSpan()
        }
        refresh()
      }}
    />
  )
}
