'use client'

// A meeting's recording page (google-meeting-service.md §8.4): the stable link in its notes, signing fresh URLs on every visit.
import { useEffect, useRef } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useFormatter, useTranslations } from 'next-intl'
import { ApiError, type MeetingRecordingDto } from '@/lib/api'
import { transcribedOnly } from '@/lib/meeting-sound'
import { meetingName } from '@/lib/meetings'
import { useOrgs } from '@/lib/org-context'
import { type RecordingHandle, useMeetingRecording } from '@/components/console/RecordingAudio'
import { EnlargedLayer, useEnlargedRecording } from '@/components/console/RecordingEnlarged'
import { RecordingPlayer, SharedScreenFiles, type RenewRecording } from '@/components/console/RecordingPlayer'
import { SoundLine } from '@/components/console/notes/NotesRecording'
import { useNotesTranscript } from '@/components/console/notes/NotesTranscript'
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
  const name = meetingName(recording, useTranslations('Integrations.googleMeeting.quickJoin')('recent.unnamed'))
  // Whoever may view the notes may read the transcript; it is asked for only where a player can go along with it.
  const transcript = useNotesTranscript(
    recording.notesArtifactId ?? '',
    recording.notesArtifactId && recording.files.length > 0 ? recording.meetingId : undefined
  )
  const players = useRef(new Map<number, RecordingHandle>())
  const enlarged = useEnlargedRecording({
    files: recording.files,
    title: name,
    transcript,
    player: (part) => players.current.get(part)
  })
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
            nothing ? null : recording.kept ? t('kept') : t('temporary'),
            recording.files.length === 1 ? megabytes(recording.files[0]!.bytes) : null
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
        {recording.files.map((file) => {
          const label = recording.files.length > 1 ? t('part', { n: file.part }) : name
          return (
            <li key={file.part} className="flex flex-col gap-2 px-4 py-3" data-recording-part={file.part}>
              {recording.files.length > 1 ? (
                <div className="flex items-center gap-3">
                  <span className="flex-1 font-sans text-[13px] font-medium leading-normal">{label}</span>
                  <span className="font-mono text-[12px] text-(--text-tertiary)">{megabytes(file.bytes)}</span>
                </div>
              ) : null}
              <RecordingPlayer
                ref={(player) => {
                  if (player) players.current.set(file.part, player)
                  return () => void players.current.delete(file.part)
                }}
                file={file}
                screens={recording.screens}
                label={label}
                renew={onExpired}
                enlarged={enlarged}
              />
            </li>
          )
        })}
      </ul>
      <EnlargedLayer view={enlarged} />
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

function Missing({ children }: { children: string }) {
  return (
    <div className="card flex items-start gap-2 p-3 text-[13px] text-(--text-secondary)">
      <Icon name="circle-exclamation-point" size={15} className="mt-[2px] flex-none text-(--status-paused)" />
      <span>{children}</span>
    </div>
  )
}

const megabytes = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MB`
