'use client'

// The page of an artifact that is notes, from Notes and from Artifacts (notes.md §7.3): one header bar, the notes, and the source conversation or a meeting's recording and transcript in the dock.
import { Segmented } from '@/components/ui/Segmented'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { NotesSource, useNotesSource } from '@/components/console/notes/NotesSource'
import { NotesRecording, useNotesRecording } from '@/components/console/notes/NotesRecording'
import { NotesTranscript, useNotesTranscript } from '@/components/console/notes/NotesTranscript'
import { MeetingApprovals, useMeetingApprovals } from '@/components/console/notes/MeetingApprovals'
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

/** How often a meeting's notes are read again while the agent works on them. */
const NOTES_EVERY_MS = 10_000
/** The agent goes over the notes once more after the call, for at most this long. */
const NOTES_AFTER_MS = 30 * 60_000

/** Reads a meeting's notes again during the call and a while after it, so the page moves to each newer revision. */
function useNotesFollow(artifactId: string, live: boolean, endedAt: string | undefined) {
  const { activeOrg } = useOrgs()
  const { mutate } = useSWRConfig()
  const orgId = activeOrg?.id
  useEffect(() => {
    const until = live ? Infinity : endedAt ? Date.parse(endedAt) + NOTES_AFTER_MS : 0
    if (!(until > Date.now())) return
    const timer = setInterval(() => {
      if (Date.now() > until) clearInterval(timer)
      else if (!document.hidden) void mutate(consoleKeys.artifact(orgId, artifactId))
    }, NOTES_EVERY_MS)
    return () => clearInterval(timer)
  }, [mutate, orgId, artifactId, live, endedAt])
}

/** What the notes were written from, for whoever the Control Plane lets read it; `shown` is false where it answers 404. */
function useNotesOrigin(artifact: ArtifactDto) {
  const readable = artifactsContentDomain() !== undefined
  const from = artifact.notesSource
  const meeting = from?.kind === 'meeting'
  const source = useNotesSource(artifact.id, readable && !!from && !meeting)
  const meetingId = meeting && readable && featureFlagEnabled('meetings') ? from.meetingId : undefined
  const transcript = useNotesTranscript(artifact.id, meetingId)
  const recording = useNotesRecording(meetingId)
  // Until the final transcript is there; the call itself may be over a little earlier.
  const live = transcript.live !== undefined
  const inCall = live && !transcript.live!.over
  const approvals = useMeetingApprovals(inCall ? meetingId : undefined)
  useNotesFollow(artifact.id, live, recording.read.data?.endedAt)
  const { mutate: readRecording } = recording.read
  const wasLive = useRef(false)
  useEffect(() => {
    if (wasLive.current && !live) void readRecording()
    wasLive.current = live
  }, [live, readRecording])
  // Held with the reads: switching renders them again, and SWR reports only the fields a render has used.
  const [view, setView] = useState<'notes' | 'source'>('notes')
  return {
    view,
    setView,
    key: meeting ? ('transcript' as const) : ('conversation' as const),
    shown: meeting ? !transcript.hidden || recording.read.data !== undefined : !source.hidden,
    // A shared screen fills the phone.
    full: recording.full,
    inCall,
    approvals: inCall ? <MeetingApprovals read={approvals} /> : null,
    pane: meeting ? (
      <div className="flex min-h-0 flex-1 flex-col">
        {live ? null : <NotesRecording recording={recording} />}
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
  const origin = useNotesOrigin(artifact)
  return (
    <>
      <NotesSwitch origin={origin}>{children}</NotesSwitch>
      {origin.approvals}
    </>
  )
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
          {origin.inCall ? <InCallChip /> : <NotesKindChip artifact={artifact} />}
          {/* A phone's bar has no room for both. */}
          {artifact.notesSource?.kind === 'meeting' && !(isMobile && origin.inCall) && (
            <InvitedByChip meetingId={artifact.notesSource.meetingId} />
          )}
        </>
      }
      {...(artifact.notesSource ? { agentId: artifact.notesSource.agentId } : {})}
      parts={
        isMobile || !origin.approvals
          ? parts
          : {
              ...parts,
              body: (
                <>
                  {parts.body}
                  {origin.approvals}
                </>
              )
            }
      }
      docked={origin.shown}
      rename={rename}
    />
  )

  // A phone has no dock: the two switch in place.
  if (isMobile)
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col">
        <NotesSwitch origin={origin}>{notes}</NotesSwitch>
        {origin.approvals}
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

/** Stands in for the kind while the notetaker is in the call. */
function InCallChip() {
  const t = useTranslations('Notes')
  return (
    <span data-notes-in-call="" className={`${HEADER_CHIP_WHOLE} gap-[6px] bg-(--surface-active)`}>
      <span aria-hidden className="h-[7px] w-[7px] flex-none rounded-full bg-(--status-error)" />
      {t('inCall')}
    </span>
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
