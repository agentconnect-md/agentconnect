'use client'

// The artifact and notes pages' main column, laid out like a session (artifacts.md §11.3, notes.md §7.3): one header bar, then the body edge to edge.
import { Fragment, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { EditableTitle, type TitleRename } from '@/components/console/EditableTitle'
import { HeaderPeople } from '@/components/console/HeaderPeople'
import { AgentIconView } from '@/components/marks'
import { Icon } from '@/components/ui'
import { agentLabel } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import type { ArtifactViewerParts } from './ArtifactViewer'

// The session detail page's header chip.
export const HEADER_CHIP =
  'inline-flex h-6 min-w-0 flex-[0_1_auto] items-center gap-1 rounded-[6px] px-[7px] font-sans text-[12px] font-medium leading-normal text-(--text-secondary)'
// On desktop the header's divider runs from the nav's edge, continuing the nav's own line at 52px, as a session page's does.
const HEADER_RULE =
  'desktop:before:pointer-events-none desktop:before:absolute desktop:before:top-[17px] desktop:before:-left-[30px] desktop:before:h-px desktop:before:bg-(--border-subtle)'
// It stops at the dock's column, and reaches the page's edge where the dock is a drawer or is not drawn.
const RULE_TO_DOCK = 'desktop:before:right-0 desktop:max-wide:before:-right-[30px]'
const RULE_TO_PAGE = 'desktop:before:-right-[30px]'
const HEADER_BAR =
  'relative flex min-w-0 flex-none items-center gap-2 px-4 max-desktop:border-b max-desktop:border-(--border-subtle) max-desktop:bg-(--surface-card) max-desktop:py-[9px] desktop:h-[52px] desktop:-mt-[34px] desktop:pl-0'
// Where the dock is a drawer, its fixed Panels toggle sits over the bar's right end, so the bar leaves it room.
const HEADER_BAR_DOCKED = `${HEADER_BAR} desktop:max-wide:pr-11`

/** A place or folder before the title, linking to its list. */
export interface ArtifactCrumb {
  id: string
  label: string
  href: string
}

export function ArtifactPageColumn({
  title,
  crumbs = [],
  chip,
  agentId,
  parts,
  docked,
  rename
}: {
  title: string
  /** The place and folders the artifact is in, top first (artifacts.md §11.3). */
  crumbs?: ArtifactCrumb[]
  /** Beside the title: the notes' platform and kind, or the source a fork was made from. */
  chip?: ReactNode
  /** The agent whose card the header shows, when the console knows it. */
  agentId?: string
  parts: ArtifactViewerParts
  /** Whether the page draws the dock beside the column. */
  docked: boolean
  /** The viewer's in-place rename, when they may rename it. */
  rename?: TitleRename | undefined
}) {
  const t = useTranslations('Artifacts.folders')
  const { agents } = useConsoleData()
  const { orgPath } = useOrgs()
  const agent = agentId ? agents.find((a) => a.id === agentId) : undefined
  return (
    <div
      data-artifact-column=""
      className={`relative flex h-full min-h-0 min-w-0 flex-1 flex-col ${HEADER_RULE} ${docked ? RULE_TO_DOCK : RULE_TO_PAGE}`}
    >
      <div data-artifact-header="" className={docked ? HEADER_BAR_DOCKED : HEADER_BAR}>
        <div className="flex min-w-0 items-center gap-2">
          {/* The mobile app bar carries the title, as on a session page. */}
          <div className="hidden min-w-0 items-center gap-1 desktop:flex">
            {crumbs.length > 0 ? (
              <nav
                aria-label={t('breadcrumbs')}
                data-artifact-breadcrumbs=""
                className="flex min-w-0 items-center gap-1 font-sans text-[17px] leading-normal tracking-[-.01em]"
              >
                {crumbs.map((crumb) => (
                  <Fragment key={crumb.id}>
                    <Link
                      href={crumb.href}
                      title={crumb.label}
                      data-crumb={crumb.id}
                      className="min-w-0 max-w-[160px] truncate text-(--text-secondary) no-underline hover:text-(--text-primary)"
                    >
                      {crumb.label}
                    </Link>
                    <Icon name="chevron-right" size={14} color="var(--text-tertiary)" className="flex-none" />
                  </Fragment>
                ))}
              </nav>
            ) : null}
            <EditableTitle value={title} rename={rename} />
          </div>
          {chip}
        </div>
        <span className="flex-1" />
        {agent ? (
          <HeaderPeople
            agents={[
              {
                agentId: agent.id,
                label: agentLabel(agent),
                href: orgPath(`/agents/${agent.id}`),
                avatar: <AgentIconView icon={agent.icon} runtime={agent.runtime} size={18} />
              }
            ]}
            focusAgentId={agent.id}
            onFocusChange={() => undefined}
            people={[]}
          />
        ) : null}
        <div className="flex flex-none items-center gap-2">{parts.actions}</div>
      </div>
      {parts.notices}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-(--surface-card)">{parts.body}</div>
      {parts.dialog}
    </div>
  )
}
