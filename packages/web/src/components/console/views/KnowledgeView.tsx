'use client'

// Knowledge (`/knowledge`): the Handbook, which is the organization record's three entries, its topic pages, their recent changes and the documents, above external memory (organization-handbook.md §9).

import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { fmtDate, getOrganizationRecord, type OrganizationKnowledgeDto } from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import {
  HANDBOOK_ICONS,
  RECORD_KINDS,
  useRecordName,
  useRecordSummary,
  useResearchStatus,
  type RecordKind
} from '@/components/console/handbook'
import { HandbookTopics } from '@/components/console/HandbookTopics'
import { HandbookLearning } from '@/components/console/HandbookLearning'
import { HandbookChanges } from '@/components/console/HandbookChanges'
import { HandbookDocuments } from '@/components/console/HandbookDocuments'
import { AgentVisibilityCell } from '@/components/console/VisibilityField'
import { MemoryConnectionsCard } from '@/components/console/MemoryConnectionsCard'
import { LoadingState } from '@/components/marks'
import { Icon } from '@/components/ui'

const HANDBOOK_GRID = 'grid-cols-[auto_minmax(0,1fr)] desktop:grid-cols-[auto_minmax(0,1fr)_140px_104px] gap-3'
function ErrorNote({ message }: { message: string }) {
  return (
    <div className="card flex items-center justify-center gap-2 px-5 py-10 font-sans text-[13px] text-(--text-tertiary)">
      <Icon name="triangle-exclamation-point" size={16} />
      {message}
    </div>
  )
}

/** One quiet Handbook row: the entry's icon, name and one-line summary, its readers and its last update. */
function HandbookRow({ kind, record }: { kind: RecordKind; record: OrganizationKnowledgeDto }) {
  const { orgPath } = useOrgs()
  const name = useRecordName()
  const summary = useRecordSummary()
  return (
    <Link href={orgPath(`/knowledge/${record.id}`)} className={`row click ${HANDBOOK_GRID}`}>
      <span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] border border-(--border-subtle) bg-(--surface-sunken)">
        <Icon name={HANDBOOK_ICONS[kind]} size={15} color="var(--text-secondary)" />
      </span>
      <div className="min-w-0">
        <div className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">{name(kind)}</div>
        <div className="truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
          {summary(kind, record.content)}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 desktop:hidden">
          <AgentVisibilityCell visibility={record.visibility} readers={record.readers} />
          <span className="font-sans text-[11px] font-normal leading-normal text-(--text-tertiary)">
            {fmtDate(record.updatedAt)}
          </span>
        </div>
      </div>
      <div className="hidden min-w-0 desktop:block">
        <AgentVisibilityCell visibility={record.visibility} readers={record.readers} />
      </div>
      <span className="hidden font-sans text-[12px] font-normal leading-normal text-(--text-secondary) desktop:inline">
        {fmtDate(record.updatedAt)}
      </span>
    </Link>
  )
}

function Handbook() {
  const t = useTranslations('Knowledge.handbook')
  const { activeOrg } = useOrgs()
  const status = useResearchStatus()
  const record = useSWR(consoleKeys.organizationRecord(activeOrg?.id), () => getOrganizationRecord())
  const entries = RECORD_KINDS.flatMap((kind) => {
    const entry = record.data?.entries.find((candidate) => candidate.kind === kind)
    return entry ? [{ kind, entry }] : []
  })
  const error = record.error instanceof Error ? record.error.message : null
  return (
    <section className="mb-6">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="font-sans text-[15px] font-semibold leading-normal text-(--text-primary)">{t('title')}</h2>
        {record.data && (
          <span className="font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
            {status(record.data.research)}
          </span>
        )}
      </div>
      {record.isLoading && !record.data ? (
        <div className="card">
          <LoadingState size={22} padding={20} />
        </div>
      ) : error ? (
        <ErrorNote message={error} />
      ) : entries.length === 0 ? (
        <div className="card flex items-center gap-3 px-4 py-4 font-sans text-[13px] font-normal leading-normal text-(--text-tertiary)">
          <Icon name="book-open" size={16} />
          {t('noRecord')}
        </div>
      ) : (
        <div className="card">
          {entries.map(({ kind, entry }) => (
            <HandbookRow key={kind} kind={kind} record={entry} />
          ))}
        </div>
      )}
      <HandbookTopics />
      <HandbookLearning />
      <HandbookChanges />
      <HandbookDocuments />
    </section>
  )
}

export default function KnowledgeView() {
  const t = useTranslations('Knowledge')
  const { myRole } = useOrgs()
  return (
    <div className="wrap max-desktop:p-4">
      <p className="psub mt-0 mb-4">{t('description')}</p>
      <Handbook />
      <MemoryConnectionsCard canManage={myRole === 'owner'} />
    </div>
  )
}
