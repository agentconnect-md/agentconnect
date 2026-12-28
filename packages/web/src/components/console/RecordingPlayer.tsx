'use client'

// One part of a meeting's recording: its sound, and above it what was shared on screen at that moment (google-meeting-service.md §7.6). The sound leads.
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode, type Ref } from 'react'
import { useTranslations } from 'next-intl'
import { RecordingAudio, SoundLoading, type RecordingHandle } from '@/components/console/RecordingAudio'
import { Button, Icon } from '@/components/ui'
import { Dialog, DialogBody, DialogHeader } from '@/components/ui/Dialog'
import { Segmented } from '@/components/ui/Segmented'
import type { MeetingRecordingDto, MeetingScreenFileDto } from '@/lib/api'
import { silencesOf, type Stretch } from '@/lib/meeting-sound'
import {
  followSound,
  playTime,
  shareFileAt,
  shareNumber,
  sharesAt,
  sharesOf,
  shareStretches,
  type Share
} from '@/lib/shared-screens'
import { isMobileViewport } from '@/lib/use-is-mobile'

/** How often the picture is held against the sound. */
const FOLLOW_MS = 200
const POSITION_EVENTS = ['timeupdate', 'seeking', 'seeked'] as const
const STATE_EVENTS = [
  'play',
  'playing',
  'pause',
  'ended',
  'durationchange',
  'emptied',
  'ratechange',
  'volumechange'
] as const

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
/** The picture's place on the page and in the dialog. */
const FRAME = 'aspect-video max-h-[56dvh] w-full rounded-md'
/** A phone, held either way. */
const isSmallViewport = () => isMobileViewport() || window.matchMedia('(max-height: 500px)').matches

type RecordingFile = MeetingRecordingDto['files'][number]
/** Reads the recording again, for a file whose URL no longer works. */
export type RenewRecording = () => Promise<MeetingRecordingDto | undefined> | void

/** A stretch of one file, in its seconds. */
interface Span {
  from: number
  to: number
}

const screenKey = (file: MeetingScreenFileDto) => `${file.part}:${file.share}:${file.startMs}`

function usePlayback(audio: HTMLAudioElement | null) {
  const [playback, setPlayback] = useState({ at: 0, playing: false, duration: 0, speed: 1, volume: 1 })
  useEffect(() => {
    if (!audio) return
    const read = () =>
      setPlayback((was) => ({
        // A file being fetched again has no position yet: it goes on where it was.
        at: audio.readyState === 0 ? was.at : audio.currentTime,
        playing: !audio.paused && !audio.ended,
        duration: Number.isFinite(audio.duration) ? audio.duration : was.duration,
        speed: audio.playbackRate,
        volume: audio.muted ? 0 : audio.volume
      }))
    const events = [...POSITION_EVENTS, ...STATE_EVENTS]
    for (const event of events) audio.addEventListener(event, read)
    return () => {
      for (const event of events) audio.removeEventListener(event, read)
    }
  }, [audio])
  const seek = useCallback(
    (to: number) => {
      if (!audio) return
      audio.currentTime = to
      setPlayback((was) => ({ ...was, at: to }))
    },
    [audio]
  )
  const setSpeed = (speed: number) => {
    if (!audio) return
    // A file fetched again starts with the default one.
    audio.defaultPlaybackRate = speed
    audio.playbackRate = speed
  }
  const setVolume = (volume: number) => {
    if (!audio) return
    audio.muted = volume === 0
    if (volume > 0) audio.volume = volume
  }
  // Goes back to what it was before.
  const toggleMuted = () => {
    if (audio) audio.muted = !audio.muted
  }
  return { ...playback, seek, setSpeed, setVolume, toggleMuted }
}

export function RecordingPlayer({
  file,
  screens,
  active = true,
  renew,
  label,
  onSpan,
  onLoading,
  onFull,
  ref
}: {
  file: RecordingFile
  /** The meeting's shared screens; those of this part are shown. */
  screens?: MeetingRecordingDto['screens']
  /** Whether this part is the one on the page; another loads no picture. */
  active?: boolean
  renew: RenewRecording
  label: string
  onSpan?: (state: 'playing' | 'paused' | 'over') => void
  onLoading?: (loading: boolean) => void
  /** The picture takes the whole phone, or no longer does: a page laid out by its width must not remove the player when the phone is turned. */
  onFull?: (full: boolean) => void
  ref?: Ref<RecordingHandle>
}) {
  const t = useTranslations('MeetingRecording')
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null)
  const playback = usePlayback(audio)
  const { at, duration } = playback
  const [chosen, setChosen] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [enlarged, setEnlarged] = useState<'dialog' | 'full'>()
  const enlarge = (to: 'dialog' | 'full' | undefined) => {
    setEnlarged(to)
    onFull?.(to === 'full')
  }
  const close = () => enlarge(undefined)
  const shares = useMemo(() => sharesOf(screens?.files ?? [], file.part), [screens, file.part])

  const partStart = file.startMs ?? 0
  const now = partStart + at * 1000
  const on = sharesAt(shares, now)
  // A choice made by hand lasts until that share ends.
  if (chosen && !on.some((share) => share.key === chosen)) setChosen(undefined)
  const share = on.find((s) => s.key === chosen) ?? on.at(-1)
  const screen = share && shareFileAt(share, now)
  const names = useShareNames(shares)

  const length = duration || ((file.endMs ?? shares.at(-1)?.endMs ?? 0) - partStart) / 1000
  const shows = active && audio && share && screen
  // Who is shown, and what can be done with the picture; `actions` stand after the download.
  const heading = (actions: ReactNode) =>
    shows ? (
      <div className="flex min-h-7 min-w-0 flex-1 items-center gap-2">
        {on.length > 1 ? (
          <Segmented
            ariaLabel={t('screens.choose')}
            size="sm"
            value={share.key}
            onChange={setChosen}
            options={on.map((s) => ({
              value: s.key,
              label: names.get(s.key)!.short,
              ariaLabel: names.get(s.key)!.full
            }))}
            itemClassName="max-w-[180px] truncate whitespace-nowrap"
            className="min-w-0 overflow-x-auto"
          />
        ) : (
          <span className="min-w-0 truncate font-sans text-[12px] font-medium leading-normal">
            {names.get(share.key)!.full}
          </span>
        )}
        <a
          className="iconbtn ml-auto flex-none"
          href={screen.url}
          download
          aria-label={t('screens.download')}
          title={t('screens.download')}
        >
          <Icon name="download" size={14} />
        </a>
        {actions}
      </div>
    ) : null
  const view = (className: string) =>
    shows ? (
      <SharedScreen
        key={screenKey(screen)}
        file={screen}
        audio={audio}
        ahead={(partStart - screen.startMs) / 1000}
        label={names.get(share.key)!.full}
        renew={renew}
        className={className}
      />
    ) : null
  const nobody = (className: string) => (
    <div
      className={`flex items-center justify-center bg-(--surface-sunken) font-sans text-[13px] leading-normal text-(--text-tertiary) ${className}`}
    >
      {t('screens.nobody')}
    </div>
  )
  const span = ({ startMs, endMs }: Stretch): Span => ({
    from: Math.max(0, (startMs - partStart) / 1000),
    // The file's own length differs a little from the end it is given.
    to: endMs >= (file.endMs ?? Infinity) ? length : Math.min(length, (endMs - partStart) / 1000)
  })
  const download = <DownloadAudio url={file.url} />
  const bar = (
    <PlayBar
      screens={shareStretches(shares).map(span)}
      silences={silencesOf(file, partStart + length * 1000).map(span)}
      length={length}
      playback={playback}
      loading={loading}
      label={label}
      download={download}
      onToggle={() => (audio?.paused ? void audio.play().catch(() => undefined) : audio?.pause())}
    />
  )

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {shows ? (
        <div className="flex min-w-0 flex-col gap-2" data-shared-screen={share.key}>
          {heading(
            <button
              type="button"
              className="iconbtn flex-none"
              aria-label={t('screens.enlarge')}
              title={t('screens.enlarge')}
              onClick={() => enlarge(isSmallViewport() ? 'full' : 'dialog')}
            >
              <Icon name="maximize-2" size={14} />
            </button>
          )}
          {/* While it is enlarged its place on the page stays, so nothing moves behind the dialog and its button gets the focus back. */}
          {enlarged ? <div className={`${FRAME} bg-(--surface-sunken)`} /> : view(FRAME)}
        </div>
      ) : null}
      <RecordingAudio
        ref={ref}
        url={file.url}
        label={label}
        onRenew={async () => (await renew())?.files.find((f) => f.part === file.part)?.url}
        onSpan={onSpan}
        onLoading={(on) => {
          setLoading(on)
          onLoading?.(on)
        }}
        onElement={setAudio}
        bar={bar}
        download={download}
      />
      {enlarged === 'dialog' ? (
        <Dialog onClose={close} dismissOnBackdrop className="desktop:max-w-[min(1280px,94vw)]">
          <DialogHeader>{t('screens.title')}</DialogHeader>
          <DialogBody>
            <div className="flex min-w-0 flex-col gap-3">
              {shows ? (
                <div className="flex min-w-0 flex-col gap-2" data-shared-screen={share.key}>
                  {heading(null)}
                  {view(FRAME)}
                </div>
              ) : (
                nobody(FRAME)
              )}
              {bar}
            </div>
          </DialogBody>
        </Dialog>
      ) : null}
      {enlarged === 'full' ? (
        <FullPicture onClose={close} heading={heading(null)} bar={bar}>
          {view('h-full w-full') ?? nobody('h-full w-full')}
        </FullPicture>
      ) : null}
    </div>
  )
}

/** The picture over a whole phone, on its side while the phone is held upright; a tap hides the controls that lie on it. */
function FullPicture({
  onClose,
  heading,
  bar,
  children
}: {
  onClose: () => void
  heading: ReactNode
  bar: ReactNode
  children: ReactNode
}) {
  const t = useTranslations('MeetingRecording')
  const tc = useTranslations('Common.actions')
  const [controls, setControls] = useState(true)
  return (
    <Dialog
      bare
      onClose={onClose}
      ariaLabel={t('screens.title')}
      className="fixed inset-0 overflow-hidden bg-(--surface-sunken)"
    >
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
          {controls && heading ? (
            <div className="pointer-events-auto flex min-w-0 flex-1 rounded-md bg-(--surface-card) p-1 pl-2">
              {heading}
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
    </Dialog>
  )
}

/** What each share is called, its presenter's name in the switch; with a number where two at once would be called the same. */
function useShareNames(shares: readonly Share[]): Map<string, { short: string; full: string }> {
  const t = useTranslations('MeetingRecording')
  return useMemo(
    () =>
      new Map(
        shares.map((share) => {
          const number = shareNumber(shares, share)
          const nth = number ? ` ${number}` : ''
          const full = share.presenter ? t('screens.of', { name: share.presenter }) : t('screens.unnamed')
          return [share.key, { short: (share.presenter ?? full) + nth, full: full + nth }]
        })
      ),
    [shares, t]
  )
}

/** The console's ghost button, larger under a thumb. */
const CONTROL = 'dsbtn dsbtn-ghost h-8 flex-none px-0 max-desktop:h-9'
const ICON_CONTROL = `${CONTROL} w-8 max-desktop:w-9`

function DownloadAudio({ url }: { url: string }) {
  const t = useTranslations('MeetingRecording')
  return (
    <a className={ICON_CONTROL} href={url} download aria-label={t('downloadAudio')} title={t('downloadAudio')}>
      <Icon name="download" size={15} />
    </a>
  )
}

function PlayBar({
  screens,
  silences,
  length,
  playback,
  loading,
  label,
  download,
  onToggle
}: {
  /** Where a screen was shared, in seconds of this file. */
  screens: Span[]
  /** Where no audio was recorded. */
  silences: Span[]
  length: number
  playback: ReturnType<typeof usePlayback>
  loading: boolean
  label: string
  download: ReactNode
  onToggle: () => void
}) {
  const t = useTranslations('MeetingRecording')
  const { at, playing, seek, speed, setSpeed, volume, setVolume, toggleMuted } = playback
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-col" data-recording-bar="">
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          className="dsbtn dsbtn-primary mr-1 h-8 w-8 flex-none rounded-full p-0 max-desktop:h-9 max-desktop:w-9"
          aria-label={playing ? t('pause') : t('play')}
          onClick={onToggle}
        >
          <Icon name={playing ? 'pause' : 'play'} size={14} />
        </button>
        <span
          className="flex-none font-sans text-[13px] leading-normal text-(--text-primary) tabular-nums"
          data-recording-time=""
        >
          {playTime(at)} <span className="text-(--text-tertiary)">/ {playTime(length)}</span>
        </span>
        <div className="flex min-w-0 flex-1 pl-1">
          <SoundLoading on={loading} />
        </div>
        <div className="group/volume flex flex-none items-center">
          {/* A phone has its own keys for this, and an iPhone lets no page set it. */}
          <Slider
            max={1}
            step={0.05}
            value={volume}
            ariaLabel={t('volume')}
            onChange={setVolume}
            className="h-7 w-0 opacity-0 transition-[width,opacity] group-focus-within/volume:w-14 group-focus-within/volume:opacity-100 group-hover/volume:w-14 group-hover/volume:opacity-100 max-desktop:hidden"
          />
          <button
            type="button"
            className={ICON_CONTROL}
            aria-label={t(volume ? 'mute' : 'unmute')}
            title={t(volume ? 'mute' : 'unmute')}
            onClick={toggleMuted}
          >
            <Icon name={volume ? 'volume-2' : 'volume-x'} size={15} />
          </button>
        </div>
        <select
          className={`${CONTROL} appearance-none px-1 text-center font-medium [&>option]:bg-(--surface-card) [&>option]:text-(--text-primary)`}
          aria-label={t('speed')}
          title={t('speed')}
          value={speed}
          onChange={(event) => setSpeed(Number(event.target.value))}
        >
          {SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
        {download}
      </div>
      <TimeBar screens={screens} silences={silences} length={length} at={at} seek={seek} />
    </div>
  )
}

/** The bar of the whole recording: thick where a screen was shared, dashed where audio was off. */
function TimeBar({
  screens,
  silences,
  length,
  at,
  seek
}: {
  screens: Span[]
  silences: Span[]
  length: number
  at: number
  seek: (to: number) => void
}) {
  const t = useTranslations('MeetingRecording')
  const range = ({ from, to }: Span) => ({ from: playTime(from), to: playTime(to) })
  const screenName = (span: Span) => t('screens.during', range(span))
  const silenceName = (span: Span) => t('audioOffDuring', range(span))
  const place = ({ from, to }: Span) => ({
    left: `${percent(from, length)}%`,
    width: `${percent(to - from, length)}%`
  })
  const played = ({ from, to }: Span) => (
    <span className="block h-full bg-(--brand)" style={{ width: `${percent(at - from, to - from)}%` }} />
  )
  const stretch = 'absolute top-1/2 min-w-[3px] -translate-y-1/2'
  return (
    <>
      {/* The thumb's half stands out on both sides, so the track itself is as wide as the row above. */}
      <Slider
        max={Math.max(1, Math.ceil(length))}
        step={1}
        value={Math.min(at, length)}
        end={length}
        ariaLabel={t('position')}
        ariaValueText={playTime(at)}
        onChange={(to) => seek(Math.min(to, length))}
        className="-mx-2 h-7"
        track={
          <>
            {spansBetween(silences, length).map((span) => (
              <span
                key={span.from}
                className={`${stretch} h-1 overflow-hidden rounded-full bg-(--border-default)`}
                style={place(span)}
              >
                {played(span)}
              </span>
            ))}
            {silences.map((span) => (
              <span
                key={span.from}
                className={`${stretch} h-3 text-(--text-tertiary)`}
                style={place(span)}
                title={silenceName(span)}
                data-stretch="no-sound"
              >
                <Dashes />
              </span>
            ))}
            {screens.map((span) => (
              <span
                key={span.from}
                className={`${stretch} h-[10px] overflow-hidden rounded-[3px] bg-(--border-default)`}
                style={place(span)}
                title={screenName(span)}
                data-stretch="screen"
              >
                {played(span)}
              </span>
            ))}
            {screens.flatMap((screen) =>
              silences.flatMap((silence) => {
                const both = { from: Math.max(screen.from, silence.from), to: Math.min(screen.to, silence.to) }
                return both.from < both.to ? (
                  <span
                    key={`${screen.from}:${silence.from}`}
                    className={`${stretch} h-[10px] text-(--text-tertiary)`}
                    style={place(both)}
                    title={`${screenName(screen)}\n${silenceName(silence)}`}
                    data-stretch="screen-no-sound"
                  >
                    <Dashes />
                    <span
                      className="absolute inset-y-0 left-0 overflow-hidden bg-(--brand) text-white"
                      style={{ width: `${percent(at - both.from, both.to - both.from)}%` }}
                    >
                      <Dashes />
                    </span>
                  </span>
                ) : (
                  []
                )
              })
            )}
          </>
        }
      />
      {screens.length + silences.length > 0 ? (
        <ul className="sr-only">
          {[
            ...screens.map((span) => ({ at: span.from, name: screenName(span) })),
            ...silences.map((span) => ({ at: span.from, name: silenceName(span) }))
          ]
            .sort((a, b) => a.at - b.at)
            .map(({ name }) => (
              <li key={name}>{name}</li>
            ))}
        </ul>
      ) : null}
    </>
  )
}

const Dashes = () => (
  <span className="absolute inset-x-0 top-1/2 h-[2px] -translate-y-1/2 bg-[repeating-linear-gradient(90deg,currentColor_0_3px,transparent_3px_7px)]" />
)

/** What `spans`, in their order, leave of a recording this long. */
function spansBetween(spans: readonly Span[], length: number): Span[] {
  const rest: Span[] = []
  let from = 0
  for (const span of [...spans, { from: length, to: length }]) {
    if (span.from > from) rest.push({ from, to: span.from })
    from = Math.max(from, span.to)
  }
  return rest
}

/** Opens the tooltip of the stretch under the pointer, which the slider's unseen input covers. */
function pointAtStretch({ currentTarget: input, clientX, pointerType, buttons }: PointerEvent<HTMLInputElement>) {
  if (pointerType !== 'mouse' || buttons) return
  const under = [...input.parentElement!.querySelectorAll('[data-stretch]')]
    .filter((el) => {
      const { left, right } = el.getBoundingClientRect()
      return left <= clientX && clientX <= right
    })
    .at(-1)
  const over = new window.PointerEvent('pointerover', { bubbles: true, pointerType, relatedTarget: input })
  ;(under ?? input).dispatchEvent(over)
}

/** A range drawn by hand, as browsers draw theirs differently. */
function Slider({
  max,
  step,
  value,
  end = max,
  ariaLabel,
  ariaValueText,
  onChange,
  className,
  track
}: {
  max: number
  step: number
  value: number
  /** The value at the track's end, where that is not a whole step. */
  end?: number
  ariaLabel: string
  ariaValueText?: string
  onChange: (value: number) => void
  className: string
  /** Drawn in place of the plain track. */
  track?: ReactNode
}) {
  const at = `${percent(value, end)}%`
  return (
    // The input itself is unseen and lies over all of it, so a drag can start anywhere on it.
    <div className={`relative ${className}`}>
      <input
        type="range"
        min={0}
        max={max}
        step={step}
        value={value}
        aria-label={ariaLabel}
        aria-valuetext={ariaValueText}
        onChange={(event) => onChange(Number(event.target.value))}
        onPointerMove={track ? pointAtStretch : undefined}
        className="peer absolute inset-0 z-[1] m-0 h-full w-full cursor-pointer opacity-0"
      />
      <div
        className="pointer-events-none absolute inset-x-2 inset-y-0 peer-focus-visible:[&>i]:shadow-(--focus-ring)"
        aria-hidden="true"
      >
        {track ?? (
          <span className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-(--border-default)">
            <span className="block h-full rounded-full bg-(--brand)" style={{ width: at }} />
          </span>
        )}
        <i
          className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-(--brand)"
          style={{ left: at }}
        />
      </div>
    </div>
  )
}

const percent = (value: number, of: number) => (of > 0 ? Math.max(0, Math.min(100, (value / of) * 100)) : 0)

/** One file's picture, without sound, in step with the audio. Nothing that happens to it stops the sound. */
function SharedScreen({
  file,
  audio,
  ahead,
  label,
  renew,
  className
}: {
  file: MeetingScreenFileDto
  audio: HTMLAudioElement
  ahead: number
  label: string
  renew: RenewRecording
  className: string
}) {
  const t = useTranslations('MeetingRecording')
  const video = useRef<HTMLVideoElement>(null)
  // Kept through a renewal; a new URL is taken when this one fails.
  const [src, setSrc] = useState(file.url)
  const [state, setState] = useState<'loading' | 'shown' | 'failed'>('loading')
  const renewed = useRef(false)

  useEffect(() => {
    const follow = () => {
      if (video.current) followSound(video.current, audio, ahead)
    }
    follow()
    const timer = setInterval(follow, FOLLOW_MS)
    const events = ['seeking', 'play', 'playing', 'pause', 'waiting'] as const
    for (const event of events) audio.addEventListener(event, follow)
    return () => {
      clearInterval(timer)
      for (const event of events) audio.removeEventListener(event, follow)
    }
  }, [audio, ahead])

  const fetchAgain = async () => {
    renewed.current = true
    setState('loading')
    const read = await Promise.resolve(renew()).catch(() => undefined)
    const next = read?.screens?.files.find((f) => screenKey(f) === screenKey(file))?.url
    if (next && next !== src) setSrc(next)
    else setState('failed')
  }
  const refresh = () => {
    const el = video.current
    if (el && !el.error) setState(el.seeking || el.readyState < 2 ? 'loading' : 'shown')
  }

  return (
    <div className={`relative overflow-hidden bg-(--surface-sunken) ${className}`} data-shared-screen-state={state}>
      <video
        ref={video}
        className={`h-full w-full object-contain ${state === 'failed' ? 'hidden' : ''}`}
        src={src}
        muted
        playsInline
        preload="auto"
        aria-label={label}
        // Goes to its place before its first picture is shown.
        onLoadedMetadata={(event) => followSound(event.currentTarget, audio, ahead)}
        onLoadedData={() => {
          renewed.current = false
          refresh()
        }}
        onSeeking={refresh}
        onSeeked={refresh}
        onWaiting={refresh}
        onCanPlay={refresh}
        onPlaying={refresh}
        onError={() => {
          if (file.url !== src) setSrc(file.url)
          else if (!renewed.current) void fetchAgain()
          else setState('failed')
        }}
      />
      {state === 'loading' ? (
        <span
          role="status"
          className="absolute bottom-2 left-2 inline-flex items-center gap-1 rounded-sm bg-black/70 px-2 py-1 font-sans text-[12px] leading-normal text-white"
        >
          <Icon name="loader-circle" size={13} className="flex-none animate-spin" />
          {t('screens.loading')}
        </span>
      ) : null}
      {state === 'failed' ? (
        <div
          role="alert"
          className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center font-sans text-[13px] leading-normal text-(--status-error)"
        >
          {t('screens.failed')}
          <Button variant="secondary" size="sm" onClick={() => void fetchAgain()}>
            {t('retry')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** Every video of a meeting, to download with its sound. */
export function SharedScreenFiles({ screens }: { screens: NonNullable<MeetingRecordingDto['screens']> }) {
  const t = useTranslations('MeetingRecording')
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0" data-shared-screen-files="">
      {screens.files.map((file) => (
        <li key={screenKey(file)} className="flex min-w-0 items-center gap-3 font-sans text-[13px] leading-normal">
          <span className="min-w-0 truncate">
            {file.presenter ? t('screens.of', { name: file.presenter }) : t('screens.unnamed')}
          </span>
          <span className="flex-none font-mono text-[12px] text-(--text-tertiary)">
            {playTime(file.startMs / 1000)}–{playTime(file.endMs / 1000)}
          </span>
          <a className="lnk ml-auto flex-none text-[12px]" href={file.url} download>
            {t('download')}
          </a>
        </li>
      ))}
    </ul>
  )
}
