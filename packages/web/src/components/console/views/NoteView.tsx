'use client'

// A notes page (`/notes/[id]`, notes.md §7.3), laid out like a session: one header bar, the notes, and the source conversation or a meeting's recording and transcript in the dock.
import { Segmented } from '@/components/ui/Segmented'
import { useState } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { NotesSource, useNotesSource } from '@/components/console/notes/NotesSource'
import { NotesRecording, useNotesRecording } from '@/components/console/notes/NotesRecording'
import { NotesTranscript, useNotesTranscript } from '@/components/console/notes/NotesTranscript'
import { SessionDock, type DockTab } from '@/components/console/dock/SessionDock'
import ArtifactView from '@/components/console/views/ArtifactView'
import { ArtifactPageColumn, HEADER_CHIP } from '@/components/console/artifact/ArtifactPageColumn'
import type { ArtifactViewerParts } from '@/components/console/artifact/ArtifactViewer'
import { useArtifactRename } from '@/components/console/artifact/useArtifactRename'
import { PlatformMark } from '@/components/marks'
import { type ArtifactDto, artifactsContentDomain } from '@/lib/artifact'
import { fetchMeetingRecording } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useConsoleData } from '@/lib/data-context'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { useIsMobile } from '@/lib/use-is-mobile'

export default function NoteView() {
  return <ArtifactView frame={(artifact, parts) => <NotePage artifact={artifact} parts={parts} />} />
}

function NotePage({ artifact, parts }: { artifact: ArtifactDto; parts: ArtifactViewerParts }) {
  const t = useTranslations('Notes')
  const narrow = useIsMobile()
  const [view, setView] = useState<'notes' | 'source'>('notes')
  const rename = useArtifactRename(artifact)
  // The Control Plane answers whoever can view the notes in the organization; a 404 hides the dock.
  const readable = artifactsContentDomain() !== undefined
  const meeting = artifact.notesSource?.kind === 'meeting'
  const source = useNotesSource(artifact.id, readable && !meeting)
  const meetingId = artifact.notesSource?.kind === 'meeting' ? artifact.notesSource.meetingId : undefined
  const shown = readable && featureFlagEnabled('meetings') ? meetingId : undefined
  const transcript = useNotesTranscript(artifact.id, shown)
  const recording = useNotesRecording(shown)
  // While a shared screen fills a phone the page keeps the layout it had, or turning the phone would remove the player.
  const [isMobile, setIsMobile] = useState(narrow)
  if (!recording.full && isMobile !== narrow) setIsMobile(narrow)
  const pane = meeting ? !transcript.hidden || recording.read.data !== undefined : !source.hidden
  const sourceKey = meeting ? 'transcript' : 'conversation'
  const tabs: DockTab[] = [
    meeting
      ? { key: 'transcript', label: t('page.view.transcript'), icon: 'captions' }
      : { key: 'conversation', label: t('page.view.conversation'), icon: 'messages-square' }
  ]
  const sourcePane = meeting ? (
    <div className="flex min-h-0 flex-1 flex-col">
      <NotesRecording recording={recording} />
      <NotesTranscript transcript={transcript} recording={recording} />
    </div>
  ) : (
    <NotesSource read={source} />
  )

  const notes = (
    <ArtifactPageColumn
      title={artifact.title}
      chip={
        <>
          <NotesKindChip artifact={artifact} />
          {artifact.notesSource?.kind === 'meeting' && <InvitedByChip meetingId={artifact.notesSource.meetingId} />}
        </>
      }
      {...(artifact.notesSource ? { agentId: artifact.notesSource.agentId } : {})}
      parts={parts}
      docked={pane}
      rename={rename}
    />
  )

  // A phone has no dock: the two switch in place.
  if (isMobile)
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col">
        {pane && (
          <Segmented
            ariaLabel={t('page.view.label')}
            value={view}
            onChange={setView}
            options={(['notes', 'source'] as const).map((value) => {
              const key = value === 'notes' ? 'notes' : sourceKey
              return { value, label: t(`page.view.${key}`), data: { 'data-notes-view': key } }
            })}
            className="m-3 self-start"
          />
        )}
        {pane && view === 'source' ? sourcePane : notes}
      </div>
    )

  return (
    <div className="relative flex h-full min-h-0 items-stretch" data-notes-page="">
      {notes}
      {pane ? (
        <SessionDock
          tabs={tabs}
          activeKey={sourceKey}
          onTabChange={() => undefined}
          label={meeting ? t('transcript.title') : t('source.title')}
        >
          {sourcePane}
        </SessionDock>
      ) : null}
    </div>
  )
}

function NotesKindChip({ artifact }: { artifact: ArtifactDto }) {
  const t = useTranslations('Notes')
  const { integrations } = useConsoleData()
  const source = artifact.notesSource
  if (!source) return null
  const platform = source.integrationId ? integrations.find((i) => i.id === source.integrationId)?.platform : undefined
  return (
    <span data-notes-kind={source.kind} className={HEADER_CHIP}>
      {source.kind === 'meeting' ? (
        <Icon name="video" size={14} className="flex-none" />
      ) : platform ? (
        <span className="imark h-[14px] w-[14px] flex-none rounded-xs">
          <PlatformMark platform={platform} />
        </span>
      ) : null}
      <span className="truncate">{t(`kind.${source.kind}`)}</span>
    </span>
  )
}

/** Who sent the notetaker into the meeting, from the meeting's recording read; nothing while it is unknown or unreadable. */
function InvitedByChip({ meetingId }: { meetingId: string }) {
  const t = useTranslations('Notes')
  const { activeOrg } = useOrgs()
  const enabled = featureFlagEnabled('meetings')
  const { data } = useSWR(
    enabled ? consoleKeys.meetingRecording(activeOrg?.id, meetingId) : null,
    ([, orgId, , id]: readonly [string, string, string, string]) => fetchMeetingRecording(id, orgId),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  if (!data?.invitedBy) return null
  return (
    <span data-notes-invited-by="" className={HEADER_CHIP} title={t('invitedBy', { name: data.invitedBy })}>
      <span className="truncate">{t('invitedBy', { name: data.invitedBy })}</span>
    </span>
  )
}
