'use client'

// The page of an artifact that is notes, from Notes and from Artifacts (notes.md §7.3): one header bar, the notes, and the source conversation or a meeting's recording and transcript in the dock.
import { Segmented } from '@/components/ui/Segmented'
import { useState, type ReactNode } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { NotesSource, useNotesSource } from '@/components/console/notes/NotesSource'
import { NotesRecording, useNotesRecording } from '@/components/console/notes/NotesRecording'
import { NotesTranscript, useNotesTranscript } from '@/components/console/notes/NotesTranscript'
import { SessionDock } from '@/components/console/dock/SessionDock'
import {
  type ArtifactCrumb,
  ArtifactPageColumn,
  HEADER_CHIP_WHOLE,
  HEADER_CHIP_YIELDS
} from '@/components/console/artifact/ArtifactPageColumn'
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

/** What the notes were written from, for whoever the Control Plane lets read it; `shown` is false where it answers 404. */
function useNotesOrigin(artifact: ArtifactDto) {
  const readable = artifactsContentDomain() !== undefined
  const from = artifact.notesSource
  const meeting = from?.kind === 'meeting'
  const source = useNotesSource(artifact.id, readable && !!from && !meeting)
  const meetingId = meeting && readable && featureFlagEnabled('meetings') ? from.meetingId : undefined
  const transcript = useNotesTranscript(artifact.id, meetingId)
  const recording = useNotesRecording(meetingId)
  // Held with the reads: switching renders them again, and SWR reports only the fields a render has used.
  const [view, setView] = useState<'notes' | 'source'>('notes')
  return {
    view,
    setView,
    key: meeting ? ('transcript' as const) : ('conversation' as const),
    shown: meeting ? !transcript.hidden || recording.read.data !== undefined : !source.hidden,
    // A shared screen fills the phone.
    full: recording.full,
    pane: meeting ? (
      <div className="flex min-h-0 flex-1 flex-col">
        <NotesRecording recording={recording} />
        <NotesTranscript transcript={transcript} recording={recording} />
      </div>
    ) : (
      <NotesSource read={source} />
    )
  }
}

type NotesOrigin = ReturnType<typeof useNotesOrigin>

/** The notes and their source in one column with a switch, where there is no room for a dock beside them. */
function NotesSwitch({ origin, children }: { origin: NotesOrigin; children: ReactNode }) {
  const t = useTranslations('Notes')
  const { view, setView } = origin
  // One tree either way, so the notes stay mounted when the source's answer arrives.
  return (
    <>
      {origin.shown && (
        <Segmented
          ariaLabel={t('page.view.label')}
          value={view}
          onChange={setView}
          options={(['notes', 'source'] as const).map((value) => {
            const key = value === 'notes' ? 'notes' : origin.key
            return { value, label: t(`page.view.${key}`), data: { 'data-notes-view': key } }
          })}
          className="m-3 flex-none self-start"
        />
      )}
      {origin.shown && view === 'source' ? origin.pane : children}
    </>
  )
}

/** The notes' body with their source, for the viewer in place on a session page. */
export function NotesInPlace({ artifact, children }: { artifact: ArtifactDto; children: ReactNode }) {
  return <NotesSwitch origin={useNotesOrigin(artifact)}>{children}</NotesSwitch>
}

export function NotesPage({
  artifact,
  parts,
  crumbs
}: {
  artifact: ArtifactDto
  parts: ArtifactViewerParts
  /** The way back to the Artifacts list; none when opened from Notes. */
  crumbs?: ArtifactCrumb[]
}) {
  const t = useTranslations('Notes')
  const narrow = useIsMobile()
  const rename = useArtifactRename(artifact)
  const origin = useNotesOrigin(artifact)
  // While a shared screen fills a phone the page keeps the layout it had, or turning the phone would remove the player.
  const [isMobile, setIsMobile] = useState(narrow)
  if (!origin.full && isMobile !== narrow) setIsMobile(narrow)
  const meeting = artifact.notesSource?.kind === 'meeting'

  const notes = (
    <ArtifactPageColumn
      title={artifact.title}
      {...(crumbs ? { crumbs } : {})}
      chip={
        <>
          <NotesKindChip artifact={artifact} />
          {artifact.notesSource?.kind === 'meeting' && <InvitedByChip meetingId={artifact.notesSource.meetingId} />}
        </>
      }
      {...(artifact.notesSource ? { agentId: artifact.notesSource.agentId } : {})}
      parts={parts}
      docked={origin.shown}
      rename={rename}
    />
  )

  // A phone has no dock: the two switch in place.
  if (isMobile)
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col">
        <NotesSwitch origin={origin}>{notes}</NotesSwitch>
      </div>
    )

  return (
    <div className="relative flex h-full min-h-0 items-stretch" data-notes-page="">
      {notes}
      {origin.shown ? (
        <SessionDock
          tabs={[
            {
              key: origin.key,
              label: t(`page.view.${origin.key}`),
              icon: meeting ? 'captions' : 'messages-square'
            }
          ]}
          activeKey={origin.key}
          onTabChange={() => undefined}
          label={meeting ? t('transcript.title') : t('source.title')}
        >
          {origin.pane}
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
    <span data-notes-kind={source.kind} className={HEADER_CHIP_WHOLE}>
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
    <span data-notes-invited-by="" className={HEADER_CHIP_YIELDS} title={t('invitedBy', { name: data.invitedBy })}>
      <span className="truncate">{t('invitedBy', { name: data.invitedBy })}</span>
    </span>
  )
}
