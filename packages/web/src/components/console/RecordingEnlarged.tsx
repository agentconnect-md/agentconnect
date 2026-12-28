'use client'

// A recording over the whole window (google-meeting-service.md §7.6): the picture, or who speaks where there is none, with the transcript at its right.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import {
  type FollowedTranscript,
  NotesTranscript,
  type NotesTranscriptRead
} from '@/components/console/notes/NotesTranscript'
import type { RecordingHandle } from '@/components/console/RecordingAudio'
import { Icon } from '@/components/ui'
import { Dialog } from '@/components/ui/Dialog'
import type { MeetingRecordingDto } from '@/lib/api'
import { recordingPlace, SPAN_LEAD_MS, spokenAt, transcriptFilePage } from '@/lib/notes'
import { isMobileViewport } from '@/lib/use-is-mobile'

/** Without a move or a key for this long, the bars leave a playing full screen. */
const IDLE_MS = 3_000
/** A phone, held either way. */
const isSmallViewport = () => isMobileViewport() || window.matchMedia('(max-height: 500px)').matches

type Files = MeetingRecordingDto['files']
const NO_FILES: Files = []

/** One meeting's enlarged view, whichever of its parts plays in it; `show` puts another part on the page behind it. */
export function useEnlargedRecording({
  files = NO_FILES,
  title,
  transcript,
  player,
  show
}: {
  files?: Files
  title: string
  transcript?: NotesTranscriptRead
  player: (part: number) => RecordingHandle | undefined
  show?: (part: number) => void
}) {
  // A phone keeps the layout it was opened with when it is turned.
  const [open, setOpen] = useState<{ part: number; phone: boolean } | null>(null)
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  // Remembered for as long as the page is open.
  const [reading, setReading] = useState(true)
  const file = transcript && !transcript.paged && !transcript.live ? transcript.file.data : undefined
  const { segments, clock } = useMemo(
    () => ({
      segments: file ? (transcriptFilePage(file).segments ?? []) : [],
      clock: file ? Date.parse(file.startedAt) : 0
    }),
    [file]
  )
  const now = useRef({ open, player, show })
  useEffect(() => {
    now.current = { open, player, show }
  })
  const jump = useCallback(
    (startMs: number) => {
      const { open, player, show } = now.current
      const at = recordingPlace(files, startMs)
      if (!open || !at) return
      const current = player(open.part)
      const playing = current?.playing() ?? false
      const as = at.part === open.part ? undefined : current?.listening()
      if (at.part !== open.part) {
        current?.pause()
        show?.(at.part)
        setOpen({ ...open, part: at.part })
      }
      player(at.part)?.seek(Math.max(0, at.second - SPAN_LEAD_MS / 1000), playing, as)
    },
    [files]
  )
  const enlarge = useCallback((part: number) => setOpen({ part, phone: isSmallViewport() }), [])
  const close = useCallback(() => setOpen(null), [])
  return useMemo(
    () => ({
      files,
      title,
      transcript,
      segments,
      clock,
      open,
      slot,
      setSlot,
      reading,
      setReading,
      jump,
      enlarge,
      close
    }),
    [files, title, transcript, segments, clock, open, slot, reading, jump, enlarge, close]
  )
}

export type EnlargedRecording = ReturnType<typeof useEnlargedRecording>

/** The layer itself. The part that plays draws into it, so another part takes over without leaving full screen. */
export function EnlargedLayer({ view }: { view: EnlargedRecording }) {
  if (!view.open) return null
  return createPortal(
    // The dock beside the notes would keep it under the console's floating cards.
    <Dialog
      bare
      onClose={view.close}
      // Where the browser leaves full screen by Escape itself, the key never comes here.
      onEscape={() => (document.fullscreenElement ? void document.exitFullscreen() : view.close())}
      ariaLabel={view.title}
      className={`fixed inset-0 overflow-hidden ${view.open.phone ? 'bg-(--surface-sunken)' : 'bg-(--surface-app)'}`}
      data-recording-enlarged=""
    >
      <div ref={view.setSlot} className="contents" />
    </Dialog>,
    document.body
  )
}

/** What one part draws into the open layer. */
export function EnlargedPart({
  view,
  at,
  partStart,
  playing,
  who,
  download,
  picture,
  bar,
  row
}: {
  view: EnlargedRecording
  /** The part's position in seconds. */
  at: number
  partStart: number
  playing: boolean
  /** Who shares, or the choice between several. */
  who: ReactNode
  /** Saves the shared screen. */
  download: (className: string) => ReactNode
  picture: ReactNode
  /** The controls over the bar, for a phone. */
  bar: ReactNode
  /** The controls and the bar in one line. */
  row: ReactNode
}) {
  const { segments, clock, open, slot, title } = view
  const spoken = spokenAt(segments, clock + partStart, clock + partStart + at * 1000 + SPAN_LEAD_MS)
  if (!open || !slot) return null
  const stage = picture ?? <Speaker name={spoken?.speaker} text={spoken?.text} title={title} />
  return createPortal(
    open.phone ? (
      <Phone onClose={view.close} who={who} download={download('iconbtn')} bar={bar}>
        {stage}
      </Phone>
    ) : (
      <Window view={view} playing={playing} who={who} download={download(HEAD_BUTTON)} row={row} current={spoken?.seq}>
        {stage}
      </Window>
    ),
    slot
  )
}

const HEAD_BUTTON = 'dsbtn dsbtn-ghost h-8 w-8 flex-none px-0'

function Window({
  view,
  playing,
  who,
  download,
  row,
  current,
  children
}: {
  view: EnlargedRecording
  playing: boolean
  who: ReactNode
  download: ReactNode
  row: ReactNode
  current: number | undefined
  children: ReactNode
}) {
  const t = useTranslations('MeetingRecording')
  const tn = useTranslations('Notes.transcript')
  const tc = useTranslations('Common.actions')
  const { files, slot, title, transcript, segments, reading, setReading, jump, close } = view
  const layer = slot?.closest<HTMLElement>('[role="dialog"]') ?? null
  const full = useFullScreen(layer)
  const idle = useIdle(layer, full.on && playing)
  const follow = useMemo<FollowedTranscript>(
    () => ({ files, current, playing, onJump: jump }),
    [files, current, playing, jump]
  )
  const readable = transcript !== undefined && segments.length > 0
  const shown = readable && reading
  // In full screen the bars lie on the picture, so it keeps its size when they leave.
  const bar = `z-[1] flex flex-none items-center bg-(--surface-app) transition-opacity ${full.on ? 'absolute inset-x-0' : ''} ${idle ? 'pointer-events-none opacity-0' : ''}`
  const toggle = t(reading ? 'closeTranscript' : 'openTranscript')
  return (
    <div
      className={`relative flex h-full w-full flex-col ${idle ? 'cursor-none' : ''}`}
      {...(idle ? { 'data-recording-idle': '' } : {})}
    >
      <div className={`${bar} top-0 h-12 gap-1 border-b border-(--border-subtle) pr-2 pl-4`} data-tooltip-below="">
        <span className="mr-2 min-w-0 truncate font-sans text-[14px] font-semibold leading-normal">{title}</span>
        <div className="flex min-w-0 flex-1 items-center">{who}</div>
        {readable ? (
          <button
            type="button"
            className={`${HEAD_BUTTON} ${reading ? 'bg-(--surface-active) text-(--text-primary)' : ''}`}
            aria-pressed={reading}
            aria-label={tn('title')}
            title={toggle}
            onClick={() => setReading(!reading)}
          >
            <Icon name="captions" size={16} />
          </button>
        ) : null}
        {download}
        {full.offered ? (
          <button
            type="button"
            className={HEAD_BUTTON}
            aria-label={t(full.on ? 'exitFullScreen' : 'fullScreen')}
            title={t(full.on ? 'exitFullScreen' : 'fullScreen')}
            onClick={full.toggle}
          >
            <Icon name={full.on ? 'minimize' : 'maximize'} size={16} />
          </button>
        ) : null}
        <button type="button" className={HEAD_BUTTON} aria-label={tc('close')} title={tc('close')} onClick={close}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1 bg-[#0b0810]" data-recording-stage="">
          {children}
        </div>
        {shown ? (
          <aside
            className={`flex w-[min(320px,42%)] flex-none flex-col border-l border-(--border-subtle) bg-(--surface-app) ${full.on && !idle ? 'pt-12 pb-14' : ''}`}
          >
            <div
              className="flex flex-none items-center justify-between pt-2 pr-2 pl-4 font-sans text-[13px] font-semibold leading-normal"
              data-tooltip-below=""
            >
              {tn('title')}
              <button
                type="button"
                className={HEAD_BUTTON}
                aria-label={toggle}
                title={toggle}
                onClick={() => setReading(false)}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
            <NotesTranscript transcript={transcript} follow={follow} />
          </aside>
        ) : null}
      </div>
      <div className={`${bar} bottom-0 h-14 border-t border-(--border-subtle) px-4`}>{row}</div>
    </div>
  )
}

/** The browser's own full screen for `layer`; not offered where it has none, as on an iPhone. */
function useFullScreen(layer: HTMLElement | null) {
  const [on, setOn] = useState(false)
  useEffect(() => {
    const read = () => setOn(!!layer && document.fullscreenElement === layer)
    read()
    document.addEventListener('fullscreenchange', read)
    return () => document.removeEventListener('fullscreenchange', read)
  }, [layer])
  return {
    on,
    offered: !!document.fullscreenEnabled,
    toggle: () => void (on ? document.exitFullscreen() : layer?.requestFullscreen())?.catch(() => undefined)
  }
}

/** Whether nobody moved the pointer or pressed a key in `layer` for a while; never while not `watched`. */
function useIdle(layer: HTMLElement | null, watched: boolean): boolean {
  const [idle, setIdle] = useState(false)
  useEffect(() => {
    if (!layer || !watched) return
    let timer: ReturnType<typeof setTimeout>
    const wake = () => {
      clearTimeout(timer)
      setIdle(false)
      timer = setTimeout(() => setIdle(true), IDLE_MS)
    }
    wake()
    const events = ['pointermove', 'pointerdown', 'wheel', 'keydown', 'focusin'] as const
    for (const event of events) layer.addEventListener(event, wake, { passive: true })
    return () => {
      clearTimeout(timer)
      setIdle(false)
      for (const event of events) layer.removeEventListener(event, wake)
    }
  }, [layer, watched])
  return idle
}

/** Stands where no screen is shared: who speaks and what is said, or the meeting where that is not known. */
function Speaker({ name, text, title }: { name?: string; text?: string; title: string }) {
  return (
    // Dark in both themes, as the picture's own background is.
    <div
      className="flex h-full w-full flex-col items-center justify-center gap-3 bg-[radial-gradient(circle_at_50%_42%,#4a1836_0,#1f1430_45%,#0e0f1c_100%)] px-[8%] text-center font-sans text-white"
      data-recording-speaker={name ?? ''}
    >
      <span className="flex h-20 w-20 flex-none items-center justify-center rounded-full bg-white/15 text-[32px] font-semibold leading-none">
        {name ? [...name.trim()][0]?.toUpperCase() : <Icon name="video" size={32} />}
      </span>
      {name || !text ? (
        <span className="max-w-full truncate text-[14px] font-semibold leading-normal">{name ?? title}</span>
      ) : null}
      {text ? (
        <p className="m-0 line-clamp-6 max-w-[34em] text-[18px] leading-[1.45] text-white/90 [@media(max-height:500px)]:line-clamp-3">
          {text}
        </p>
      ) : null}
    </div>
  )
}

/** The view over a whole phone, on its side while the phone is held upright; a tap hides the controls that lie on it. */
function Phone({
  onClose,
  who,
  download,
  bar,
  children
}: {
  onClose: () => void
  who: ReactNode
  download: ReactNode
  bar: ReactNode
  children: ReactNode
}) {
  const tc = useTranslations('Common.actions')
  const [controls, setControls] = useState(true)
  return (
    <div
      className="absolute portrait:top-1/2 portrait:left-1/2 portrait:h-[100dvw] portrait:w-[100dvh] portrait:-translate-x-1/2 portrait:-translate-y-1/2 portrait:rotate-90 landscape:inset-0"
      data-full-picture=""
    >
      <div
        className="h-full w-full"
        onClick={(event) => (event.target as Element).closest('button') || setControls((was) => !was)}
      >
        {children}
      </div>
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 p-2">
        {controls && who ? (
          <div className="pointer-events-auto flex min-w-0 flex-1 items-center gap-2 rounded-md bg-(--surface-card) p-1 pl-2">
            {who}
            <span className="ml-auto flex-none">{download}</span>
          </div>
        ) : null}
        <button
          type="button"
          className="iconbtn pointer-events-auto ml-auto flex-none"
          aria-label={tc('close')}
          onClick={onClose}
        >
          <Icon name="x" size={16} />
        </button>
      </div>
      {controls ? (
        <div className="absolute inset-x-2 bottom-2 rounded-md bg-(--surface-card) px-2 py-1">{bar}</div>
      ) : null}
    </div>
  )
}
