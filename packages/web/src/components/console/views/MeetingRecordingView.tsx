'use client'

// A meeting's recording page (google-meeting-service.md §8.4): the stable link in its notes, signing fresh URLs on every visit.
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import { ApiError, fetchMeetingRecording, type MeetingRecordingDto } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useCrumbSlot } from '@/components/console/Shell'
import { LoadingState } from '@/components/marks'
import { Button, Icon } from '@/components/ui'

/** Read again this long before the URLs expire, so a page left open keeps playing. */
const RENEW_BEFORE_MS = 60_000

export default function MeetingRecordingView() {
  const t = useTranslations('MeetingRecording')
  const { meetingId } = useParams<{ meetingId: string }>()
  const { activeOrg } = useOrgs()
  const { register: registerCrumb } = useCrumbSlot()
  const crumb = t('crumb')
  useEffect(() => {
    registerCrumb({ id: meetingId, title: crumb, status: '', statusLabel: '' })
    return () => registerCrumb(null)
  }, [registerCrumb, meetingId, crumb])

  const key = consoleKeys.meetingRecording(activeOrg?.id, meetingId)
  const { data, error, mutate, isValidating } = useSWR(key, ([, orgId, , id]) => fetchMeetingRecording(id, orgId), {
    revalidateOnFocus: false,
    shouldRetryOnError: false
  })

  // The URLs last 15 minutes; a new read signs new ones before they lapse.
  const expiresAt = data?.files[0]?.expiresAt
  useEffect(() => {
    if (!expiresAt) return
    const wait = Math.max(5_000, Date.parse(expiresAt) - Date.now() - RENEW_BEFORE_MS)
    const timer = setTimeout(() => void mutate(), wait)
    return () => clearTimeout(timer)
  }, [expiresAt, mutate])

  if (!data) {
    if (!error) return <LoadingState fill />
    const status = error instanceof ApiError ? error.status : 0
    const notEnabled = error instanceof ApiError && error.code === 'MEETINGS_NOT_ENABLED'
    const [title, body] = notEnabled
      ? [t('notFound'), t('notEnabled')]
      : status === 404
        ? [t('notFound'), t('notFoundBody')]
        : status === 410
          ? [t('gone'), t('goneBody')]
          : [t('loadError'), undefined]
    return (
      <div className="wrap px-4 pt-[14px] desktop:p-0" data-recording-error={status || 'error'}>
        <div className="card flex flex-col items-start gap-2 p-5">
          <span className="font-sans text-[15px] font-semibold leading-normal">{title}</span>
          {body ? <span className="text-[13px] text-(--text-secondary)">{body}</span> : null}
          {status !== 404 && status !== 410 && !notEnabled ? (
            <Button variant="secondary" size="sm" onClick={() => void mutate()}>
              {t('retry')}
            </Button>
          ) : null}
        </div>
      </div>
    )
  }
  return <MeetingRecordingBody recording={data} renewing={isValidating} onExpired={() => void mutate()} />
}

/** The loaded recording; split out so tests render it from a DTO without the route. */
export function MeetingRecordingBody({
  recording,
  renewing,
  onExpired
}: {
  recording: MeetingRecordingDto
  renewing: boolean
  onExpired: () => void
}) {
  const t = useTranslations('MeetingRecording')
  const format = useFormatter()
  const { orgPath } = useOrgs()
  const name = recording.title ?? recording.code ?? recording.meetingId
  const ended = recording.endedAt
    ? format.dateTime(new Date(recording.endedAt), { dateStyle: 'medium', timeStyle: 'short' })
    : null
  return (
    <div className="wrap flex flex-col gap-4 px-4 pt-[14px] desktop:p-0" data-meeting-recording={recording.meetingId}>
      <div className="flex flex-col gap-1">
        <h1 className="m-0 font-sans text-[20px] font-semibold leading-normal">{t('title', { name })}</h1>
        <span className="font-sans text-[13px] font-normal leading-normal text-(--text-secondary)">
          {ended ? `${t('endedAt', { when: ended })} · ` : ''}
          {recording.invitedBy ? `${t('invitedBy', { name: recording.invitedBy })} · ` : ''}
          {recording.kept ? t('kept') : t('temporary')}
        </span>
      </div>
      {recording.partial ? (
        <div className="card flex items-start gap-2 p-3 text-[13px] text-(--text-secondary)">
          <Icon name="circle-exclamation-point" size={15} className="mt-[2px] flex-none text-(--status-paused)" />
          <span>{t('partial')}</span>
        </div>
      ) : null}
      <ul className="card m-0 flex list-none flex-col divide-y divide-(--border-subtle) p-0">
        {recording.files.map((file) => (
          <li key={file.part} className="flex flex-col gap-2 px-4 py-3" data-recording-part={file.part}>
            <div className="flex items-center gap-3">
              <span className="flex-1 font-sans text-[13px] font-medium leading-normal">
                {recording.files.length > 1 ? t('part', { n: file.part }) : name}
              </span>
              <span className="font-mono text-[12px] text-(--text-tertiary)">{megabytes(file.bytes)}</span>
              <a className="dsbtn xs dsbtn-secondary no-underline" href={file.url} download>
                {t('download')}
              </a>
            </div>
            <RecordingAudio url={file.url} onExpired={onExpired} />
          </li>
        ))}
      </ul>
      {renewing ? <span className="text-[12px] text-(--text-tertiary)">{t('expired')}</span> : null}
      <div className="flex flex-wrap items-center gap-4">
        {recording.notesArtifactId ? (
          <Link className="lnk font-sans text-[13px]" href={orgPath(`/notes/${recording.notesArtifactId}`)}>
            {t('notes')}
          </Link>
        ) : null}
        {recording.sessionId ? (
          <Link className="lnk font-sans text-[13px]" href={orgPath(`/sessions/${recording.sessionId}`)}>
            {t('conversation')}
          </Link>
        ) : null}
      </div>
    </div>
  )
}

/** Keeps the playing source while renewals arrive; switches when paused or when the old URL fails, at the same position. */
function RecordingAudio({ url, onExpired }: { url: string; onExpired: () => void }) {
  const ref = useRef<HTMLAudioElement>(null)
  const [src, setSrc] = useState(url)
  const resume = useRef<{ at: number; play: boolean } | null>(null)
  const latest = useRef(url)
  useEffect(() => {
    latest.current = url
  }, [url])

  const switchTo = (next: string) => {
    const el = ref.current
    resume.current = el && el.currentTime > 0 ? { at: el.currentTime, play: !el.paused } : null
    setSrc(next)
  }
  // A renewed URL replaces an idle or paused source at once; a playing one keeps its stream until it pauses or fails.
  useEffect(() => {
    const el = ref.current
    if (url !== src && (!el || el.paused)) switchTo(url)
  }, [url, src])

  return (
    <audio
      ref={ref}
      className="w-full"
      controls
      preload="none"
      src={src}
      onPause={() => {
        if (latest.current !== src) switchTo(latest.current)
      }}
      onLoadedMetadata={(event) => {
        const at = resume.current
        resume.current = null
        if (!at) return
        event.currentTarget.currentTime = at.at
        if (at.play) void event.currentTarget.play().catch(() => undefined)
      }}
      onError={() => {
        // A failed load on an old URL takes the renewed one; on the newest it asks for a fresh read.
        if (latest.current !== src) switchTo(latest.current)
        else onExpired()
      }}
    />
  )
}

const megabytes = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MB`
