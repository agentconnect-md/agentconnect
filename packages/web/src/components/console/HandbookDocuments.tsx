'use client'

// Documents (organization-handbook.md §9.1): what people and agents published before topic pages, collapsed; they are read, archived and restored, never written.

import { useState } from 'react'
import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { fmtDate, listOrganizationKnowledge, type OrganizationKnowledgeDto } from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import { FoldRow } from '@/components/console/HandbookTopics'
import { TagChips, useProvenanceLabel } from '@/components/console/knowledge'
import { AgentVisibilityCell } from '@/components/console/VisibilityField'
import { Icon } from '@/components/ui'

const GRID = 'grid-cols-1 desktop:grid-cols-[2.2fr_1.1fr_1.3fr_0.6fr_0.9fr] gap-3'

function DocumentRow({ record }: { record: OrganizationKnowledgeDto }) {
  const t = useTranslations('Knowledge')
  const { orgPath } = useOrgs()
  const provenance = useProvenanceLabel()
  const revision = t('revision', { value: record.currentRevision })
  return (
    <Link
      href={orgPath(`/knowledge/${record.id}`)}
      className={`row click ${GRID} ${record.archivedAt ? 'opacity-60' : ''}`}
    >
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
            {record.title}
          </span>
          {record.archivedAt && (
            <span className="badge flex-none bg-(--surface-sunken) text-[9.5px] text-(--text-disabled)">
              {t('archived')}
            </span>
          )}
        </div>
        {record.summary && (
          <div className="mt-[2px] truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
            {record.summary}
          </div>
        )}
        {record.autoPublished && (
          <div className="mt-[2px] flex min-w-0 items-center gap-[5px] font-sans text-[11.5px] font-normal leading-normal text-(--text-secondary)">
            <Icon name="bot" size={12} color="var(--text-tertiary)" className="flex-none" />
            <span className="truncate">{provenance(record)}</span>
          </div>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 desktop:hidden">
          <AgentVisibilityCell visibility={record.visibility} readers={record.readers} />
          <span className="font-mono text-[11px] font-normal leading-normal text-(--text-tertiary)">
            {revision} · {fmtDate(record.updatedAt)}
          </span>
        </div>
      </div>
      <div className="hidden min-w-0 desktop:block">
        <TagChips values={record.tags} max={3} />
      </div>
      <div className="hidden min-w-0 desktop:block">
        <AgentVisibilityCell visibility={record.visibility} readers={record.readers} />
      </div>
      <span className="mono hidden text-[12px] text-(--text-secondary) desktop:inline">{revision}</span>
      <span className="hidden font-sans text-[12px] font-normal leading-normal text-(--text-secondary) desktop:inline">
        {fmtDate(record.updatedAt)}
      </span>
    </Link>
  )
}

/** The Documents group; an organization with no document shows none of it. */
export function HandbookDocuments() {
  const t = useTranslations('Knowledge')
  const { activeOrg } = useOrgs()
  const [open, setOpen] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const knowledge = useSWR(consoleKeys.organizationKnowledge(activeOrg?.id, true), () =>
    listOrganizationKnowledge(true)
  )
  // The core entries and topic pages have their own groups.
  const documents = knowledge.data?.filter((record) => record.kind === 'entry') ?? []
  const live = documents.filter((record) => !record.archivedAt)
  const archived = documents.filter((record) => record.archivedAt)
  const error = !knowledge.data && knowledge.error instanceof Error ? knowledge.error.message : null
  if (!documents.length && !error) return null

  return (
    <div className="card mt-3 overflow-hidden" data-handbook-documents>
      <div className="cardhead">
        <span className="cardtitle">{t('documents.title')}</span>
      </div>
      {error && (
        <div className="flex items-center gap-2 px-4 py-4 font-sans text-[13px] font-normal leading-normal text-(--text-tertiary)">
          <Icon name="triangle-exclamation-point" size={16} />
          {error}
        </div>
      )}
      {live.length > 0 && (
        <FoldRow
          data-documents-fold=""
          open={open}
          label={t('documents.count', { count: live.length })}
          onToggle={() => setOpen((value) => !value)}
        />
      )}
      {open && live.map((record) => <DocumentRow key={record.id} record={record} />)}
      {archived.length > 0 && (
        <FoldRow
          data-documents-archived=""
          open={archivedOpen}
          label={t('documents.archivedCount', { count: archived.length })}
          onToggle={() => setArchivedOpen((value) => !value)}
        />
      )}
      {archivedOpen && archived.map((record) => <DocumentRow key={record.id} record={record} />)}
    </div>
  )
}
