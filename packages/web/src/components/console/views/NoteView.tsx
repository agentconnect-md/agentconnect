'use client'

// A notes page (`/notes/[id]`, notes.md §7.3): the notes in the artifact viewer, and the source conversation beside them for owners.
import { useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { NotesSource, useNotesSource } from '@/components/console/notes/NotesSource'
import ArtifactView from '@/components/console/views/ArtifactView'
import { artifactsContentDomain } from '@/lib/artifact'
import { useOrgs } from '@/lib/org-context'

export default function NoteView() {
  const t = useTranslations('Notes.page')
  const { id } = useParams<{ id: string }>()
  const { myRole, orgPath } = useOrgs()
  const source = useNotesSource(id, myRole === 'owner' && artifactsContentDomain() !== undefined)
  const [view, setView] = useState<'notes' | 'conversation'>('notes')
  const pane = !source.hidden

  return (
    <div className="flex h-[calc(100dvh-60px)] flex-col max-desktop:h-[calc(100dvh-80px-env(safe-area-inset-bottom,0px))]">
      <div className="mb-3 flex items-center gap-3 max-desktop:mx-4 max-desktop:mb-2">
        <Link
          href={orgPath('/notes')}
          className="inline-flex items-center gap-1 font-sans text-[12.5px] font-medium text-(--text-secondary) no-underline max-desktop:hidden"
          data-notes-back=""
        >
          <Icon name="chevron-left" size={14} />
          {t('back')}
        </Link>
        {pane && (
          <div className="pillbar desktop:hidden" role="group" aria-label={t('view.label')}>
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
      </div>
      <div className="flex min-h-0 flex-1 gap-4">
        {pane && (
          <div
            className={`card flex min-h-0 w-[400px] flex-none flex-col overflow-hidden max-desktop:mx-4 max-desktop:w-auto max-desktop:flex-1 max-desktop:rounded-lg ${
              view === 'conversation' ? '' : 'max-desktop:hidden'
            }`}
          >
            <NotesSource read={source} />
          </div>
        )}
        {/* The artifact page sizes itself to the viewport; here it fills what the back link leaves. */}
        <div
          className={`flex min-h-0 min-w-0 flex-1 flex-col [&>div]:h-full [&>div]:w-full ${
            pane && view === 'conversation' ? 'max-desktop:hidden' : ''
          }`}
        >
          <ArtifactView />
        </div>
      </div>
    </div>
  )
}
