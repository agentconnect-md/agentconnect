'use client'

// One part of a meeting's recording: its sound, and above it what was shared on screen at that moment (google-meeting-service.md §7.6). The sound leads.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { useTranslations } from 'next-intl'
import { RecordingAudio, type RecordingHandle } from '@/components/console/RecordingAudio'
import { Button, Icon } from '@/components/ui'
import { Dialog, DialogBody, DialogHeader } from '@/components/ui/Dialog'
import { Segmented } from '@/components/ui/Segmented'
import type { MeetingRecordingDto, MeetingScreenFileDto } from '@/lib/api'
import { silencesOf, type Stretch } from '@/lib/meeting-sound'
import {
  followSound,
  playTime,
  presenterRows,
  shareFileAt,
  shareNumber,
  sharesAt,
  sharesOf,
  type Share
} from '@/lib/shared-screens'
import { isMobileViewport } from '@/lib/use-is-mobile'

/** How often the picture is held against the sound. */
const FOLLOW_MS = 200
const ROW_COLORS = [1, 2, 3, 4, 5, 6].map((n) => `var(--chart-${n})`)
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
  onLoading: (loading: boolean) => void
  /** The picture takes the whole phone, or no longer does: a page laid out by its width must not remove the player when the phone is turned. */
  onFull?: (full: boolean) => void
  ref?: Ref<RecordingHandle>
}) {
  const t = useTranslations('MeetingRecording')
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null)
  const playback = usePlayback(audio)
  const { at, duration } = playback
  const [chosen, setChosen] = useState<string>()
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
  const silences = silencesOf(file, partStart + length * 1000)
  const bar =
    shares.length > 0 || file.sound ? (
      <PlayBar
        shares={shares}
        silences={silences}
        partStart={partStart}
        length={length}
        playback={playback}
        label={label}
        onToggle={() => (audio?.paused ? void audio.play().catch(() => undefined) : audio?.pause())}
      />
    ) : undefined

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
        onLoading={onLoading}
        onElement={setAudio}
        bar={bar}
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

function PlayBar({
  shares,
  silences,
  partStart,
  length,
  playback,
  label,
  onToggle
}: {
  shares: Share[]
  /** Where the track is pale: nothing was recorded there. */
  silences: Stretch[]
  partStart: number
  length: number
  playback: ReturnType<typeof usePlayback>
  label: string
  onToggle: () => void
}) {
  const t = useTranslations('MeetingRecording')
  const { at, playing, seek, speed, setSpeed, volume, setVolume, toggleMuted } = playback
  const rows = useMemo(() => presenterRows(shares), [shares])
  const time = 'flex-none font-mono text-[12px] leading-7 text-(--text-secondary) tabular-nums'
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-col gap-1" data-recording-bar="">
      <div className="flex min-w-0 items-start gap-2">
        <button
          type="button"
          className="iconbtn flex-none"
          aria-label={playing ? t('pause') : t('play')}
          onClick={onToggle}
        >
          <Icon name={playing ? 'pause' : 'play'} size={14} />
        </button>
        <span className={time}>{playTime(at)}</span>
        <Slider
          max={Math.max(1, Math.ceil(length))}
          step={1}
          value={Math.min(at, length)}
          end={length}
          ariaLabel={t('position')}
          ariaValueText={playTime(at)}
          onChange={(to) => seek(Math.min(to, length))}
          pale={silences.map(({ startMs, endMs }) => ({
            from: (startMs - partStart) / 1000,
            to: (endMs - partStart) / 1000
          }))}
          className="min-w-0 flex-1"
        >
          <div className="pointer-events-none px-2 pt-7" aria-hidden="true">
            {rows.map((row, i) => (
              <div
                key={row.presenter ?? ''}
                className="relative mb-[3px] h-[6px]"
                data-screen-marks={row.presenter ?? ''}
              >
                {row.files.map((file) => (
                  <span
                    key={screenKey(file)}
                    className="absolute h-full min-w-[3px] rounded-full"
                    style={{
                      background: ROW_COLORS[i % ROW_COLORS.length],
                      left: `${percent((file.startMs - partStart) / 1000, length)}%`,
                      width: `${percent((file.endMs - file.startMs) / 1000, length)}%`
                    }}
                  />
                ))}
              </div>
            ))}
          </div>
        </Slider>
        <span className={time}>{playTime(length)}</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-9">
        <ul className="m-0 flex min-w-0 list-none flex-wrap gap-x-3 gap-y-1 p-0">
          {rows.map((row, i) => (
            <li
              key={row.presenter ?? ''}
              className="flex min-w-0 items-center gap-[6px] font-sans text-[12px] leading-normal text-(--text-tertiary)"
            >
              <span
                className="h-[6px] w-[14px] flex-none rounded-full"
                style={{ background: ROW_COLORS[i % ROW_COLORS.length] }}
              />
              <span className="truncate">
                {row.presenter ? t('screens.of', { name: row.presenter }) : t('screens.unnamed')}
              </span>
            </li>
          ))}
        </ul>
        <div className="ml-auto flex flex-none items-center gap-2">
          <select
            className="h-[30px] cursor-pointer rounded-[7px] border border-(--border-default) bg-(--surface-card) px-1 font-sans text-[12px] leading-normal text-(--text-secondary)"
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
          <button
            type="button"
            className="iconbtn flex-none"
            aria-label={t(volume ? 'mute' : 'unmute')}
            title={t(volume ? 'mute' : 'unmute')}
            onClick={toggleMuted}
          >
            <Icon name={volume ? 'volume-2' : 'volume-x'} size={14} />
          </button>
          {/* A phone has its own keys for this, and an iPhone lets no page set it. */}
          <Slider
            max={1}
            step={0.05}
            value={volume}
            ariaLabel={t('volume')}
            onChange={setVolume}
            className="h-7 w-[72px] max-desktop:hidden"
          />
        </div>
      </div>
    </div>
  )
}

/** A range drawn by hand, as browsers draw theirs differently; `children` go under its track. */
function Slider({
  max,
  step,
  value,
  end = max,
  ariaLabel,
  ariaValueText,
  onChange,
  pale = [],
  className,
  children
}: {
  max: number
  step: number
  value: number
  /** The value at the track's end, where that is not a whole step. */
  end?: number
  ariaLabel: string
  ariaValueText?: string
  onChange: (value: number) => void
  /** Stretches of the track drawn pale. */
  pale?: { from: number; to: number }[]
  className: string
  children?: ReactNode
}) {
  return (
    // The input itself is unseen and lies over all of it, so dragging on a mark below the track goes there.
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
        className="peer absolute inset-0 z-[1] m-0 h-full w-full cursor-pointer opacity-0"
      />
      <div
        className="pointer-events-none absolute inset-x-2 top-3 h-1 rounded-full bg-(--border-default) peer-focus-visible:[&>i]:shadow-[0_0_0_3px_var(--brand-ring)]"
        aria-hidden="true"
      >
        <div className="h-full rounded-full bg-(--brand)" style={{ width: `${percent(value, end)}%` }} />
        {pale.map(({ from, to }) => (
          <span
            key={from}
            className="absolute inset-y-0 bg-(--surface-card) opacity-65"
            style={{ left: `${percent(from, end)}%`, width: `${percent(to - from, end)}%` }}
            data-no-sound=""
          />
        ))}
        <i
          className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-(--brand)"
          style={{ left: `${percent(value, end)}%` }}
        />
      </div>
      {children}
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
