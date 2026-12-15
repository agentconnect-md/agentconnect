'use client'

// A notes page (`/notes/[id]`, notes.md §7.3), laid out like a session: one header bar, the notes, and the source conversation in the dock.
import { Segmented } from '@/components/ui/Segmented'
import { useState } from 'react'
import { useParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { NotesSource, useNotesSource } from '@/components/console/notes/NotesSource'
import { SessionDock, type DockTab } from '@/components/console/dock/SessionDock'
import ArtifactView from '@/components/console/views/ArtifactView'
import { ArtifactPageColumn, HEADER_CHIP } from '@/components/console/artifact/ArtifactPageColumn'
import type { ArtifactViewerParts } from '@/components/console/artifact/ArtifactViewer'
import { useArtifactRename } from '@/components/console/artifact/useArtifactRename'
import { PlatformMark } from '@/components/marks'
import { type ArtifactDto, artifactsContentDomain } from '@/lib/artifact'
import { useConsoleData } from '@/lib/data-context'
import { useIsMobile } from '@/lib/use-is-mobile'

export default function NoteView() {
  const { id } = useParams<{ id: string }>()
  // The Control Plane answers whoever can view the notes in the organization; a 404 hides the dock.
  const source = useNotesSource(id, artifactsContentDomain() !== undefined)
  return <ArtifactView frame={(artifact, parts) => <NotePage artifact={artifact} parts={parts} source={source} />} />
}

function NotePage({
  artifact,
  parts,
  source
}: {
  artifact: ArtifactDto
  parts: ArtifactViewerParts
  source: ReturnType<typeof useNotesSource>
}) {
  const t = useTranslations('Notes')
  const isMobile = useIsMobile()
  const [view, setView] = useState<'notes' | 'conversation'>('notes')
  const rename = useArtifactRename(artifact)
  const pane = !source.hidden
  const tabs: DockTab[] = [{ key: 'conversation', label: t('page.view.conversation'), icon: 'messages-square' }]

  const notes = (
    <ArtifactPageColumn
      title={artifact.title}
      chip={<NotesKindChip artifact={artifact} />}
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
            options={(['notes', 'conversation'] as const).map((value) => ({
              value,
              label: t(`page.view.${value}`),
              data: { 'data-notes-view': value }
            }))}
            className="m-3 self-start"
          />
        )}
        {pane && view === 'conversation' ? <NotesSource read={source} /> : notes}
      </div>
    )

  return (
    <div className="relative flex h-full min-h-0 items-stretch" data-notes-page="">
      {notes}
      {pane ? (
        <SessionDock tabs={tabs} activeKey="conversation" onTabChange={() => undefined} label={t('source.title')}>
          <NotesSource read={source} />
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
  const platform = integrations.find((i) => i.id === source.integrationId)?.platform
  return (
    <span data-notes-kind={source.kind} className={HEADER_CHIP}>
      {platform ? (
        <span className="imark h-[14px] w-[14px] flex-none rounded-xs">
          <PlatformMark platform={platform} />
        </span>
      ) : null}
      <span className="truncate">{t(`kind.${source.kind}`)}</span>
    </span>
  )
}
