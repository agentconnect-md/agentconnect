'use client'

// Knowledge (`/knowledge`): the Handbook's rows, which are the organization record's three entries and the way to the topics, then the documents, above external memory (organization-handbook.md §9).

import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import {
  fmtDate,
  getHandbookLearning,
  getOrganizationRecord,
  listHandbookTopics,
  type HandbookTopicDto,
  type OrganizationKnowledgeDto
} from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import {
  HANDBOOK_ICONS,
  RECORD_KINDS,
  useRecordName,
  useRecordSummary,
  useResearchRunning,
  useTopicsSummary
} from '@/components/console/handbook'
import { topicNeedsPerson } from '@/components/console/HandbookTopics'
import { HandbookDocuments } from '@/components/console/HandbookDocuments'
import { AgentVisibilityCell } from '@/components/console/VisibilityField'
import { MemoryConnectionsCard } from '@/components/console/MemoryConnectionsCard'
import { LoadingState } from '@/components/marks'
import { Icon } from '@/components/ui'

const HANDBOOK_GRID = 'grid-cols-[auto_minmax(0,1fr)] desktop:grid-cols-[auto_minmax(0,1fr)_140px_104px] gap-3'

/** A line in place of the record's rows: why there are none. */
function HandbookNote({ icon, text }: { icon: string; text: string }) {
  return (
    <div className="flex items-center gap-3 border-b border-(--border-subtle) px-4 py-4 font-sans text-[13px] font-normal leading-normal text-(--text-tertiary) last:border-b-0">
      <Icon name={icon} size={16} />
      {text}
    </div>
  )
}

/** One quiet Handbook row: the page's icon, name and one-line summary, its readers and its last update. */
function HandbookRow({
  href,
  icon,
  name,
  summary,
  marker,
  visibility,
  readers,
  updatedAt
}: {
  href: string
  icon: string
  name: string
  summary: string
  marker?: string
  /** None where the pages behind the row differ in who reads them. */
  visibility?: OrganizationKnowledgeDto['visibility']
  readers?: string[]
  updatedAt: string | undefined
}) {
  const read = visibility && <AgentVisibilityCell visibility={visibility} readers={readers ?? []} />
  return (
    <Link href={href} className={`row click ${HANDBOOK_GRID}`}>
      <span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] border border-(--border-subtle) bg-(--surface-sunken)">
        <Icon name={icon} size={15} color="var(--text-secondary)" />
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">{name}</span>
          {marker && (
            <span
              data-needs-person
              className="badge flex-none bg-(--status-paused-soft) text-[9.5px] text-(--status-paused)"
            >
              {marker}
            </span>
          )}
        </div>
        <div className="truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
          {summary}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 desktop:hidden">
          {read}
          {updatedAt && (
            <span className="font-sans text-[11px] font-normal leading-normal text-(--text-tertiary)">
              {fmtDate(updatedAt)}
            </span>
          )}
        </div>
      </div>
      <div className="hidden min-w-0 desktop:block">{read}</div>
      <span className="hidden font-sans text-[12px] font-normal leading-normal text-(--text-secondary) desktop:inline">
        {updatedAt ? fmtDate(updatedAt) : ''}
      </span>
    </Link>
  )
}

/** The Topics row, level with About, Channels and People: the way to the topics and to the learning switch. */
function TopicsRow({ topics, learning }: { topics: HandbookTopicDto[]; learning: boolean | undefined }) {
  const t = useTranslations('Knowledge.handbook.topics')
  const { orgPath } = useOrgs()
  const summary = useTopicsSummary()
  const live = topics.filter((topic) => !topic.archivedAt)
  const needing = live.some((topic) => topicNeedsPerson(topic.needsPerson))
  return (
    <HandbookRow
      href={orgPath('/knowledge/topics')}
      icon="layers"
      name={t('title')}
      summary={[
        ...(live.length > 0 ? [summary(live)] : learning ? [t('none')] : []),
        ...(learning === false ? [t('learningOff')] : [])
      ].join(' · ')}
      {...(needing ? { marker: t('needsPerson') } : {})}
      {...(live.every((topic) => topic.visibility === 'all') ? { visibility: 'all' as const } : {})}
      updatedAt={live
        .map((topic) => topic.changedAt)
        .sort()
        .at(-1)}
    />
  )
}

function Handbook() {
  const t = useTranslations('Knowledge.handbook')
  const { activeOrg, orgPath } = useOrgs()
  const name = useRecordName()
  const summary = useRecordSummary()
  const running = useResearchRunning()
  const record = useSWR(consoleKeys.organizationRecord(activeOrg?.id), () => getOrganizationRecord())
  const topics = useSWR(consoleKeys.handbookTopics(activeOrg?.id), () => listHandbookTopics())
  const learning = useSWR(consoleKeys.handbookLearning(activeOrg?.id), () => getHandbookLearning())
  // Drawn once either is known, so the row and the switch behind it are there before the first topic is.
  const hasTopics = learning.data !== undefined || (topics.data?.length ?? 0) > 0
  const entries = RECORD_KINDS.flatMap((kind) => {
    const entry = record.data?.entries.find((candidate) => candidate.kind === kind)
    return entry ? [{ kind, entry }] : []
  })
  const error = record.error instanceof Error ? record.error.message : null
  return (
    <section className="mb-6">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="font-sans text-[15px] font-semibold leading-normal text-(--text-primary)">{t('title')}</h2>
        {record.data && running(record.data.research) && (
          <span className="font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
            {running(record.data.research)}
          </span>
        )}
      </div>
      {record.isLoading && !record.data ? (
        <div className="card">
          <LoadingState size={22} padding={20} />
        </div>
      ) : (
        <div className="card">
          {error ? (
            <HandbookNote icon="triangle-exclamation-point" text={error} />
          ) : (
            entries.length === 0 && <HandbookNote icon="book-open" text={t('noRecord')} />
          )}
          {entries.map(({ kind, entry }) => (
            <HandbookRow
              key={kind}
              href={orgPath(`/knowledge/${entry.id}`)}
              icon={HANDBOOK_ICONS[kind]}
              name={name(kind)}
              summary={summary(kind, entry.content)}
              visibility={entry.visibility}
              readers={entry.readers}
              updatedAt={entry.updatedAt}
            />
          ))}
          {hasTopics && <TopicsRow topics={topics.data ?? []} learning={learning.data?.enabled} />}
        </div>
      )}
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
