'use client'

// A notes page (`/notes/[id]`, notes.md §7.3), laid out like a session: one header bar, the notes, and the source conversation in the dock.
import { useState } from 'react'
import { useParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { HeaderPeople } from '@/components/console/HeaderPeople'
import { NotesSource, useNotesSource } from '@/components/console/notes/NotesSource'
import { SessionDock, type DockTab } from '@/components/console/dock/SessionDock'
import ArtifactView from '@/components/console/views/ArtifactView'
import type { ArtifactViewerParts } from '@/components/console/artifact/ArtifactViewer'
import { AgentIconView, PlatformMark } from '@/components/marks'
import { type ArtifactDto, artifactsContentDomain } from '@/lib/artifact'
import { agentLabel } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { useIsMobile } from '@/lib/use-is-mobile'

// The session detail page's header chip and bar.
const HEADER_CHIP =
  'inline-flex h-6 min-w-0 flex-[0_1_auto] items-center gap-1 rounded-[6px] px-[7px] font-sans text-[12px] font-medium leading-normal text-(--text-secondary)'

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
  const pane = !source.hidden
  const tabs: DockTab[] = [{ key: 'conversation', label: t('page.view.conversation'), icon: 'messages-square' }]

  const notes = (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <NoteHeader artifact={artifact} actions={parts.actions} />
      {parts.notices}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-(--surface-card)">{parts.body}</div>
      {parts.dialog}
    </div>
  )

  // A phone has no dock: the two switch in place.
  if (isMobile)
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col">
        {pane && (
          <div className="pillbar m-3 self-start" role="group" aria-label={t('page.view.label')}>
            {(['notes', 'conversation'] as const).map((v) => (
              <button
                key={v}
                type="button"
                className={view === v ? 'pill on' : 'pill'}
                aria-pressed={view === v}
                data-notes-view={v}
                onClick={() => setView(v)}
              >
                {t(`page.view.${v}`)}
              </button>
            ))}
          </div>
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

function NoteHeader({ artifact, actions }: { artifact: ArtifactDto; actions: ArtifactViewerParts['actions'] }) {
  const t = useTranslations('Notes')
  const { integrations, agents } = useConsoleData()
  const { orgPath } = useOrgs()
  const source = artifact.notesSource
  const platform = source ? integrations.find((i) => i.id === source.integrationId)?.platform : undefined
  const agent = source ? agents.find((a) => a.id === source.agentId) : undefined
  const agentName = agent ? agentLabel(agent) : artifact.revisions[0]?.producedBy.name
  return (
    <div
      data-notes-header=""
      className="relative flex min-w-0 flex-none items-center gap-2 border-b border-(--border-subtle) px-4 max-desktop:bg-(--surface-card) max-desktop:py-[9px] desktop:h-[52px] desktop:-mt-[34px] desktop:pl-0"
    >
      {/* The mobile app bar carries the title, as on a session page. */}
      <div className="hidden min-w-0 items-center gap-2 desktop:flex">
        <h1
          title={artifact.title}
          className="m-0 min-w-0 truncate font-sans text-[17px] font-semibold leading-normal tracking-[-.01em] text-(--text-primary)"
        >
          {artifact.title}
        </h1>
        {source ? (
          <span data-notes-kind={source.kind} className={HEADER_CHIP}>
            {platform ? (
              <span className="imark h-[14px] w-[14px] flex-none rounded-xs">
                <PlatformMark platform={platform} />
              </span>
            ) : null}
            <span className="truncate">{t(`kind.${source.kind}`)}</span>
          </span>
        ) : null}
      </div>
      <span className="flex-1" />
      {agent ? (
        <HeaderPeople
          agents={[
            {
              agentId: agent.id,
              label: agentName ?? agent.id,
              href: orgPath(`/agents/${agent.id}`),
              avatar: <AgentIconView icon={agent.icon} runtime={agent.runtime} size={18} />
            }
          ]}
          focusAgentId={agent.id}
          onFocusChange={() => undefined}
          people={[]}
        />
      ) : null}
      <div className="flex flex-none items-center gap-2">{actions}</div>
    </div>
  )
}
