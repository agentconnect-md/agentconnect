'use client'

// A meeting's recording above its transcript, beside the notes (google-meeting-service.md §8.4), and the playing of one transcript segment from it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui'
import { Segmented } from '@/components/ui/Segmented'
import { SoundLoading, useMeetingRecording, type RecordingHandle } from '@/components/console/RecordingAudio'
import { RecordingPlayer, SharedScreenFiles } from '@/components/console/RecordingPlayer'
import { ApiError, type MeetingRecordingDto } from '@/lib/api'
import { soundIn, transcribedOnly } from '@/lib/meeting-sound'
import { recordingSpan } from '@/lib/notes'

interface Clip {
  seq: number
  part: number
  playing: boolean
}

/** The recording read for one meeting's notes, its players, and the segment one of them plays. */
export function useNotesRecording(meetingId: string | undefined) {
  const read = useMeetingRecording(meetingId)
  const files = read.data?.files
  const [part, setPart] = useState<number>()
  const [clip, setClip] = useState<Clip | null>(null)
  // The part that waits for sound.
  const [loading, setLoading] = useState<number | null>(null)
  // A shared screen fills the phone.
  const [full, setFull] = useState(false)
  const players = useRef(new Map<number, RecordingHandle>())
  // The current values for `toggle`, which stays the same so the transcript's rows do not render again.
  const now = useRef({ files, clip })
  useEffect(() => {
    now.current = { files, clip }
  })

  const show = useCallback((next: number) => {
    for (const [other, player] of players.current) if (other !== next) player.pause()
    setPart(next)
  }, [])
  const toggle = useCallback(
    (seq: number, startMs: number, endMs: number) => {
      const { files, clip } = now.current
      const player = clip && players.current.get(clip.part)
      if (clip?.seq === seq && player) return clip.playing ? player.pause() : player.resumeSpan()
      const span = recordingSpan(files ?? [], startMs, endMs)
      const next = span && players.current.get(span.part)
      if (!span || !next) return
      show(span.part)
      setClip({ seq, part: span.part, playing: true })
      next.playSpan(span.from, span.to)
    },
    [show]
  )
  const onSpan = useCallback(
    (from: number, state: 'playing' | 'paused' | 'over') =>
      setClip((clip) =>
        clip?.part !== from ? clip : state === 'over' ? null : { ...clip, playing: state === 'playing' }
      ),
    []
  )
  const onLoading = useCallback(
    (from: number, on: boolean) => setLoading((part) => (on ? from : part === from ? null : part)),
    []
  )
  const forget = useCallback(() => {
    setClip(null)
    setLoading(null)
    setFull(false)
  }, [])
  const status = read.error instanceof ApiError ? read.error.status : read.error ? 0 : undefined
  return useMemo(
    () => ({
      read,
      status,
      part: part ?? files?.[0]?.part,
      show,
      players,
      clip,
      loading,
      full,
      setFull,
      toggle,
      onSpan,
      onLoading,
      forget
    }),
    [read, status, part, files, show, clip, loading, full, toggle, onSpan, onLoading, forget]
  )
}

export type NotesRecordingRead = ReturnType<typeof useNotesRecording>

export function NotesRecording({ recording }: { recording: NotesRecordingRead }) {
  const t = useTranslations('MeetingRecording')
  const { read, status, part, show, players, loading, setFull, onSpan, onLoading, forget } = recording
  const { data, mutate } = read
  // A phone's other tab takes the players away, and new ones know no paused segment.
  useEffect(() => forget, [forget])
  // A first-build meeting's recording is not the meeting service's: its notes link it.
  if (!data && status === 404) return null

  const files = data?.files ?? []
  const file = files.find((f) => f.part === part)
  const screensPartial = data?.screens?.partial ? <Line state="screens-partial">{t('screens.partial')}</Line> : null
  let body
  if (!data && status === undefined) body = <Line state="loading">{t('loading')}</Line>
  else if (!data && status === 410) body = <Line state="none">{t('none')}</Line>
  else if (!data)
    body = (
      <div className="flex items-center gap-3" role="alert" data-notes-recording-state="error">
        <span className="flex-1 font-sans text-[13px] leading-normal">{t('loadError')}</span>
        <Button variant="secondary" size="sm" onClick={() => void mutate()}>
          {t('retry')}
        </Button>
      </div>
    )
  else if (transcribedOnly(data)) body = <Line state="transcribed-only">{t('transcribedOnly')}</Line>
  else if (files.length === 0 && data.screens?.files.length)
    body = (
      <>
        <Line state="no-sound">{t('screens.noSound')}</Line>
        <SharedScreenFiles screens={data.screens} />
        {screensPartial}
      </>
    )
  else if (files.length === 0)
    body = <Line state={data.preparing ? 'preparing' : 'none'}>{data.preparing ? t('preparing') : t('none')}</Line>
  else
    body = (
      <>
        <div className="flex min-w-0 items-center gap-3">
          {files.length > 1 ? (
            <Segmented
              ariaLabel={t('recording')}
              size="sm"
              value={String(part)}
              onChange={(next) => show(Number(next))}
              options={files.map((f) => ({ value: String(f.part), label: t('part', { n: f.part }) }))}
              className="min-w-0 overflow-x-auto"
            />
          ) : (
            <span className="font-sans text-[13px] font-medium leading-normal">{t('recording')}</span>
          )}
          <SoundLoading on={loading !== null && loading === part} />
          {file ? (
            <a className="lnk ml-auto flex-none font-sans text-[12px]" href={file.url} download>
              {t('download')}
            </a>
          ) : null}
        </div>
        {/* Every part stays mounted, so each keeps its place when another is shown. */}
        {files.map((f) => (
          <div key={f.part} hidden={f.part !== part} data-notes-recording-part={f.part}>
            <RecordingPlayer
              ref={(player) => {
                if (player) players.current.set(f.part, player)
                return () => void players.current.delete(f.part)
              }}
              file={f}
              screens={data.screens}
              active={f.part === part}
              label={files.length > 1 ? t('part', { n: f.part }) : t('recording')}
              renew={() => mutate()}
              onSpan={(state) => onSpan(f.part, state)}
              onLoading={(on) => onLoading(f.part, on)}
              onFull={setFull}
            />
          </div>
        ))}
        <SoundLine files={files} />
        {data.partial ? <Line state="partial">{t('partial')}</Line> : null}
        {screensPartial}
      </>
    )
  return (
    <section
      className="flex flex-none flex-col gap-2 border-b border-(--border-subtle) px-4 py-3"
      aria-label={t('recording')}
      data-notes-recording=""
    >
      {body}
    </section>
  )
}

/** Says that audio was off for a part of the meeting, or for all of it. */
export function SoundLine({ files }: { files: MeetingRecordingDto['files'] }) {
  const t = useTranslations('MeetingRecording')
  const sound = soundIn(files)
  if (sound === 'all') return null
  return <Line state={`sound-${sound}`}>{t(sound === 'some' ? 'audioOff' : 'noAudio')}</Line>
}

function Line({ state, children }: { state: string; children: string }) {
  return (
    <div data-notes-recording-state={state} className="font-sans text-[12px] leading-normal text-(--text-tertiary)">
      {children}
    </div>
  )
}
