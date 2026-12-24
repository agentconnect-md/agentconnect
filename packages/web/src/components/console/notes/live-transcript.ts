'use client'

// A meeting's transcript and chat as they grow, read by the browser from the meeting service (google-meeting-service.md §9.6).
import { useEffect, useRef, useState } from 'react'
import { ApiError, fetchMeetingLive, type MeetingTranscriptDto, type MeetingTranscriptFileSegment } from '@/lib/api'

const EVERY_MS = 2_000
/** Between reads once the bot has left, until the final transcript is there. */
const OVER_EVERY_MS = 15_000
const SLOWEST_MS = 30_000
/** A full answer, after which more is there already. */
const FULL_PAGE = 500
/** This many failed reads in a row are told. */
const STALLED_AFTER = 3

export interface LiveTranscript {
  segments: MeetingTranscriptFileSegment[]
  /** The bot has left the call. */
  over: boolean
  /** Nothing could be read for a while; it goes on trying. */
  stalled: boolean
}

/** The transcript so far while `read` names a live one, else undefined; `readAgain` asks the Control Plane, for the final one or a fresh URL. */
export function useLiveTranscript(
  read: MeetingTranscriptDto | undefined,
  readAgain: () => Promise<unknown>
): LiveTranscript | undefined {
  const url = read?.live?.url
  // Another meeting's URL has another path; a renewed one differs only in its signature.
  const meeting = url && new URL(url).pathname
  const [state, setState] = useState<LiveTranscript & { meeting: string }>()
  const next = useRef({ meeting: '', after: 0 })
  useEffect(() => {
    if (!url || !meeting) return
    if (next.current.meeting !== meeting) next.current = { meeting, after: 0 }
    const stop = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    const again = (ms: number) => {
      if (!stop.signal.aborted) timer = setTimeout(() => void tick(), ms)
    }
    const tick = async () => {
      // A page nobody looks at asks for nothing.
      if (document.hidden) return again(EVERY_MS)
      try {
        const page = await fetchMeetingLive(url, next.current.after, stop.signal)
        if (stop.signal.aborted) return
        failures = 0
        next.current.after = page.next
        setState((was) => {
          const held = was?.meeting === meeting ? was : { meeting, segments: [], over: false, stalled: false }
          if (page.segments.length === 0 && was === held && held.over === page.over && !held.stalled) return was
          return {
            meeting,
            segments: page.segments.length ? [...held.segments, ...page.segments] : held.segments,
            over: page.over,
            stalled: false
          }
        })
        if (page.segments.length >= FULL_PAGE) return void tick()
        if (!page.over) return again(EVERY_MS)
        timer = setTimeout(
          () =>
            void readAgain()
              .catch(() => undefined)
              .then(() => again(0)),
          OVER_EVERY_MS
        )
      } catch (error) {
        if (stop.signal.aborted) return
        failures++
        if (failures === STALLED_AFTER)
          setState((was) => ({
            meeting,
            segments: [],
            over: false,
            ...(was?.meeting === meeting ? was : {}),
            stalled: true
          }))
        // An expired URL, or rows that gave way to the final transcript: the Control Plane has the next one.
        if (error instanceof ApiError && (error.status === 403 || error.status === 410))
          await readAgain().catch(() => undefined)
        again(Math.min(SLOWEST_MS, EVERY_MS * 2 ** (failures - 1)))
      }
    }
    void tick()
    return () => {
      stop.abort()
      clearTimeout(timer)
    }
  }, [url, meeting, readAgain])
  if (!meeting) return undefined
  return state?.meeting === meeting ? state : NOTHING_YET
}

const NOTHING_YET: LiveTranscript = { segments: [], over: false, stalled: false }
