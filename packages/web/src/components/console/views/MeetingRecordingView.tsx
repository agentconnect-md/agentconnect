'use client'

// A meeting's recording page (google-meeting-service.md §8.4): the stable link in its notes, signing fresh URLs on every visit.
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useFormatter, useTranslations } from 'next-intl'
import { ApiError, type MeetingRecordingDto } from '@/lib/api'
import { transcribedOnly } from '@/lib/meeting-sound'
import { useOrgs } from '@/lib/org-context'
import { SoundLoading, useMeetingRecording } from '@/components/console/RecordingAudio'
import { RecordingPlayer, SharedScreenFiles, type RenewRecording } from '@/components/console/RecordingPlayer'
import { SoundLine } from '@/components/console/notes/NotesRecording'
import { useCrumbSlot } from '@/components/console/Shell'
import { LoadingState } from '@/components/marks'
import { Button, Icon } from '@/components/ui'

export default function MeetingRecordingView() {
  const t = useTranslations('MeetingRecording')
  const { meetingId } = useParams<{ meetingId: string }>()
  const { register: registerCrumb } = useCrumbSlot()
  const crumb = t('crumb')
  useEffect(() => {
    registerCrumb({ id: meetingId, title: crumb, status: '', statusLabel: '' })
    return () => registerCrumb(null)
  }, [registerCrumb, meetingId, crumb])

  const { data, error, mutate, isValidating } = useMeetingRecording(meetingId)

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
  return <MeetingRecordingBody recording={data} renewing={isValidating} onExpired={() => mutate()} />
}

/** The loaded recording; split out so tests render it from a DTO without the route. */
export function MeetingRecordingBody({
  recording,
  renewing,
  onExpired
}: {
  recording: MeetingRecordingDto
  renewing: boolean
  onExpired: RenewRecording
}) {
  const t = useTranslations('MeetingRecording')
  const format = useFormatter()
  const { orgPath } = useOrgs()
  const nothing = transcribedOnly(recording)
  const name = recording.title ?? recording.code ?? recording.meetingId
  const ended = recording.endedAt
    ? format.dateTime(new Date(recording.endedAt), { dateStyle: 'medium', timeStyle: 'short' })
    : null
  return (
    <div className="wrap flex flex-col gap-4 px-4 pt-[14px] desktop:p-0" data-meeting-recording={recording.meetingId}>
      <div className="flex flex-col gap-1">
        <h1 className="m-0 font-sans text-[20px] font-semibold leading-normal">{t('title', { name })}</h1>
        <span className="font-sans text-[13px] font-normal leading-normal text-(--text-secondary)">
          {[
            ended ? t('endedAt', { when: ended }) : null,
            recording.invitedBy ? t('invitedBy', { name: recording.invitedBy }) : null,
            nothing ? null : recording.kept ? t('kept') : t('temporary')
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
      {recording.partial ? <Missing>{t('partial')}</Missing> : null}
      {recording.screens?.partial ? <Missing>{t('screens.partial')}</Missing> : null}
      {recording.files.length === 0 ? (
        <div className="card p-4 font-sans text-[13px] font-normal leading-normal text-(--text-secondary)">
          {nothing
            ? t('transcribedOnly')
            : recording.preparing
              ? t('preparing')
              : recording.screens?.files.length
                ? t('screens.noSound')
                : t('none')}
        </div>
      ) : null}
      <ul className="card m-0 flex list-none flex-col divide-y divide-(--border-subtle) p-0 empty:hidden">
        {recording.files.map((file) => (
          <RecordingPart
            key={file.part}
            file={file}
            label={recording.files.length > 1 ? t('part', { n: file.part }) : name}
            screens={recording.screens}
            renew={onExpired}
          />
        ))}
      </ul>
      <SoundLine files={recording.files} />
      {recording.screens?.files.length ? (
        <section className="card flex flex-col gap-2 px-4 py-3" aria-label={t('screens.title')}>
          <span className="font-sans text-[13px] font-medium leading-normal">{t('screens.title')}</span>
          <SharedScreenFiles screens={recording.screens} />
        </section>
      ) : null}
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

function RecordingPart({
  file,
  label,
  screens,
  renew
}: {
  file: MeetingRecordingDto['files'][number]
  label: string
  screens: MeetingRecordingDto['screens']
  renew: RenewRecording
}) {
  const t = useTranslations('MeetingRecording')
  const [loading, setLoading] = useState(false)
  return (
    <li className="flex flex-col gap-2 px-4 py-3" data-recording-part={file.part}>
      <div className="flex items-center gap-3">
        <span className="flex-1 font-sans text-[13px] font-medium leading-normal">{label}</span>
        <SoundLoading on={loading} />
        <span className="font-mono text-[12px] text-(--text-tertiary)">{megabytes(file.bytes)}</span>
        <a className="dsbtn xs dsbtn-secondary no-underline" href={file.url} download>
          {t('download')}
        </a>
      </div>
      <RecordingPlayer file={file} screens={screens} label={label} renew={renew} onLoading={setLoading} />
    </li>
  )
}

function Missing({ children }: { children: string }) {
  return (
    <div className="card flex items-start gap-2 p-3 text-[13px] text-(--text-secondary)">
      <Icon name="circle-exclamation-point" size={15} className="mt-[2px] flex-none text-(--status-paused)" />
      <span>{children}</span>
    </div>
  )
}

const megabytes = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MB`
