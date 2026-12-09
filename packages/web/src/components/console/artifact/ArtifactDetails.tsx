'use client'

// The standalone page's Details popover (artifacts.md §11.3), drawn as a session header's: the session it was created in, who can see it, the revision's time, its live links.
import { useId, type ReactNode } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { useHeaderPopover } from '@/components/console/header-popover'
import type { ArtifactDto } from '@/lib/artifact'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { ArtifactLinksSummary, useArtifactLinks } from './ArtifactLinks'
import { useAudienceLabel } from './ArtifactViewer'

const HEADER_ICON_BTN =
  'flex h-[26px] w-[26px] flex-none cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-(--text-tertiary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary) focus-visible:outline-none focus-visible:shadow-(--focus-ring)'

export function ArtifactDetails({ artifact, revision }: { artifact: ArtifactDto; revision: number }) {
  const t = useTranslations('Artifacts.viewer')
  const format = useFormatter()
  const audienceLabel = useAudienceLabel()
  const { agents } = useConsoleData()
  const { orgPath } = useOrgs()
  const links = useArtifactLinks(artifact.id)
  const { ref, open, setPresence, toggleTap } = useHeaderPopover()
  const panelId = useId()
  const summary = artifact.revisions.find((r) => r.number === revision)

  const rows: { key: string; icon: string; label: string; value: ReactNode; title?: string }[] = []
  // The session it was created in, while that session exists and the person can open it.
  if (artifact.originSessionId && artifact.originSessionVisible)
    rows.push({
      key: 'origin',
      icon: 'messages-square',
      label: t('detailOrigin'),
      value: (
        <Link className="lnk" href={orgPath(`/sessions/${encodeURIComponent(artifact.originSessionId)}`)}>
          {t('detailOriginLink')}
        </Link>
      )
    })
  // The header shows the card of an agent the console knows; any other is named here.
  if (summary && !agents.some((a) => a.id === summary.producedBy.agentId))
    rows.push({ key: 'agent', icon: 'bot', label: t('detailAgent'), value: summary.producedBy.name })
  rows.push({ key: 'access', icon: 'users', label: t('detailAccess'), value: audienceLabel(artifact.audience) })
  if (summary) {
    const at = new Date(summary.createdAt)
    rows.push({
      key: 'updated',
      icon: 'clock',
      label: t('detailUpdated'),
      value: format.relativeTime(at, { now: Date.now() }),
      title: format.dateTime(at, { dateStyle: 'medium', timeStyle: 'short' })
    })
  }
  if (links.length > 0)
    rows.push({
      key: 'links',
      icon: 'link',
      label: t('detailLinks'),
      value: <ArtifactLinksSummary artifactId={artifact.id} />
    })

  return (
    // The transparent padding bridges trigger and panel for the hover.
    <div
      ref={ref}
      className="flex flex-none items-center desktop:relative"
      onMouseEnter={() => setPresence('hovered', true)}
      onMouseLeave={() => setPresence('hovered', false)}
      onFocus={() => setPresence('focused', true)}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return
        setPresence('focused', false)
      }}
    >
      <button
        type="button"
        data-artifact-details=""
        className={HEADER_ICON_BTN}
        aria-label={t('details')}
        aria-haspopup="dialog"
        aria-controls={panelId}
        aria-expanded={open}
        onClick={toggleTap}
      >
        <Icon name="info" size={15} />
      </button>
      <div
        id={panelId}
        role="dialog"
        aria-label={t('detailsTitle')}
        className={`absolute top-full right-4 left-4 z-50 pt-[5px] transition-[opacity,visibility] desktop:right-0 desktop:left-auto desktop:w-max ${
          open ? 'pointer-events-auto visible opacity-100' : 'pointer-events-none invisible opacity-0'
        }`}
      >
        <div className="max-h-[min(340px,60vh)] overflow-auto rounded-[9px] border border-(--border-default) bg-(--surface-card) px-0 py-[5px] shadow-(--shadow-lg) desktop:min-w-[216px]">
          {rows.map((row) => (
            <div key={row.key} data-artifact-detail={row.key} className="flex items-center gap-[9px] px-3 py-[5px]">
              <Icon name={row.icon} size={13} color="var(--text-tertiary)" className="flex-none" />
              <span className="min-w-0 flex-1 font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)">
                {row.label}
              </span>
              <span
                {...(row.title ? { title: row.title } : {})}
                className="mono whitespace-nowrap text-[12px] font-semibold text-(--text-primary)"
              >
                {row.value}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
