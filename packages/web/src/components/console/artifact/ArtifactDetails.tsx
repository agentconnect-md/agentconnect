'use client'

// The standalone page's Details popover (artifacts.md §11.3), drawn as a session header's: the session it was created in, who can open it, the revision's time.
import type { ReactNode } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { HeaderPopover, useHeaderPopover } from '@/components/ui/HeaderPopover'
import type { ArtifactDto } from '@/lib/artifact'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { useInvitedBy } from '@/components/console/notes/useInvitedBy'
import { useAccessLabel } from './ArtifactShareDialog'

const HEADER_ICON_BTN =
  'flex h-[26px] w-[26px] flex-none cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-(--text-tertiary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary) focus-visible:outline-none focus-visible:shadow-(--focus-ring)'

export function ArtifactDetails({ artifact, revision }: { artifact: ArtifactDto; revision: number }) {
  const t = useTranslations('Artifacts.viewer')
  const format = useFormatter()
  const access = useAccessLabel(artifact)
  const invitedBy = useInvitedBy(artifact)
  const { agents } = useConsoleData()
  const { orgPath } = useOrgs()
  const popover = useHeaderPopover()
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
  if (summary && summary.producedBy.agentId === null)
    rows.push({ key: 'uploader', icon: 'upload', label: t('detailUploader'), value: summary.producedBy.name })
  else if (summary && !agents.some((a) => a.id === summary.producedBy.agentId))
    rows.push({ key: 'agent', icon: 'bot', label: t('detailAgent'), value: summary.producedBy.name })
  // The header leaves it out where the title needs the room.
  if (invitedBy) rows.push({ key: 'invited-by', icon: 'user', label: t('detailInvitedBy'), value: invitedBy })
  rows.push({ key: 'access', icon: 'users', label: t('detailAccess'), value: access })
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

  return (
    <HeaderPopover
      state={popover}
      ariaLabel={t('detailsTitle')}
      panelClassName="px-0 py-[5px] desktop:w-max desktop:min-w-[216px]"
      trigger={(props) => (
        <button type="button" data-artifact-details="" className={HEADER_ICON_BTN} aria-label={t('details')} {...props}>
          <Icon name="info" size={15} />
        </button>
      )}
    >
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
    </HeaderPopover>
  )
}
