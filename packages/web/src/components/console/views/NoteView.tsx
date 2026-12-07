'use client'

// A notes page (`/notes/[id]`, notes.md §7.3): the notes in the artifact viewer, and the source conversation beside them for owners.
import { useState } from 'react'
import { useParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { NotesSource, useNotesSource } from '@/components/console/notes/NotesSource'
import ArtifactView from '@/components/console/views/ArtifactView'
import { artifactsContentDomain } from '@/lib/artifact'
import { useOrgs } from '@/lib/org-context'

export default function NoteView() {
  const t = useTranslations('Notes.page')
  const { id } = useParams<{ id: string }>()
  const { myRole } = useOrgs()
  const source = useNotesSource(id, myRole === 'owner' && artifactsContentDomain() !== undefined)
  const [view, setView] = useState<'notes' | 'conversation'>('notes')
  const pane = !source.hidden

  // Like a session page, the shell's crumb (registered by ArtifactView) says where you are, so no header of its own.
  return (
    <div className="flex h-[calc(100dvh-60px)] min-w-0 flex-col max-desktop:h-[calc(100dvh-80px-env(safe-area-inset-bottom,0px))] max-desktop:p-4">
      {pane && (
        <div className="pillbar mb-2 self-start desktop:hidden" role="group" aria-label={t('view.label')}>
          {(['notes', 'conversation'] as const).map((v) => (
            <button
              key={v}
              type="button"
              className={view === v ? 'pill on' : 'pill'}
              aria-pressed={view === v}
              data-notes-view={v}
              onClick={() => setView(v)}
            >
              {t(`view.${v}`)}
            </button>
          ))}
        </div>
      )}
      <div className="flex min-h-0 flex-1 gap-4">
        {pane && (
          <div
            className={`card flex min-h-0 w-[400px] flex-none flex-col overflow-hidden max-desktop:w-auto max-desktop:flex-1 ${
              view === 'conversation' ? '' : 'max-desktop:hidden'
            }`}
          >
            <NotesSource read={source} />
          </div>
        )}
        <div
          className={`flex min-h-0 min-w-0 flex-1 flex-col ${pane && view === 'conversation' ? 'max-desktop:hidden' : ''}`}
        >
          <ArtifactView embedded />
        </div>
      </div>
    </div>
  )
}
