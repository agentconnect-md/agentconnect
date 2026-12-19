'use client'

// One Handbook topic page (organization-handbook.md §9.2): its facts by section with their sources and dates. Read-only.

import { useState } from 'react'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import { fmtDate, getHandbookTopic } from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import { AboutSourcesRail, TopicFactsView, topicDocument } from '@/components/console/handbook'
import { AgentVisibilityCell } from '@/components/console/VisibilityField'
import { LoadingState } from '@/components/marks'
import { Icon } from '@/components/ui'

export default function HandbookTopicView({ id }: { id: string }) {
  const t = useTranslations('Knowledge')
  const th = useTranslations('Knowledge.handbook')
  const format = useFormatter()
  const { activeOrg } = useOrgs()
  const [activeSource, setActiveSource] = useState<number | null>(null)
  const page = useSWR(consoleKeys.handbookTopic(activeOrg?.id, id), ([, , , topicId]) => getHandbookTopic(topicId))
  const topic = page.data

  if (!topic)
    return (
      <div className="wrap max-desktop:p-4">
        {page.error instanceof Error ? (
          <div className="card flex items-center justify-center gap-2 px-5 py-10 font-sans text-[13px] text-(--text-tertiary)">
            <Icon name="triangle-exclamation-point" size={16} />
            {page.error.message}
          </div>
        ) : (
          <LoadingState fill />
        )}
      </div>
    )

  const doc = topicDocument(topic.facts)
  const focus = { active: activeSource, onActive: setActiveSource }
  const revisionLabel = t('revision', { value: topic.currentRevision })
  // The name agents read the page by, shown where it says more than the title does.
  const slug = topic.slug !== topic.title ? topic.slug : null
  return (
    <div className="wrap max-desktop:p-4" data-handbook-topic>
      {/* The mobile push bar carries the title, so only the desktop renders it here. */}
      <div className="hidden min-w-0 flex-wrap items-center gap-[10px] desktop:flex">
        <h1 className="ptitle truncate">{topic.title}</h1>
        {slug && (
          <span className="font-mono text-[12px] font-normal leading-normal text-(--text-tertiary)">{slug}</span>
        )}
        <span className="badge bg-(--surface-active) text-(--text-secondary)">{revisionLabel}</span>
      </div>
      {topic.description && <p className="psub max-desktop:mt-0">{topic.description}</p>}
      <div className="mt-[9px] mb-5 flex flex-wrap items-center gap-x-3 gap-y-2 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
        {slug && <span className="font-mono desktop:hidden">{slug}</span>}
        <span className="desktop:hidden">{revisionLabel}</span>
        <AgentVisibilityCell visibility={topic.visibility} readers={topic.readers} />
        <span title={fmtDate(topic.changedAt)}>
          {th('updated', { when: format.relativeTime(new Date(topic.changedAt), { now: Date.now() }) })}
        </span>
      </div>
      <div className="grid grid-cols-1 items-start gap-[18px] desktop:grid-cols-[minmax(0,1fr)_280px]">
        <div className="card min-w-0 overflow-hidden px-5 py-4">
          <TopicFactsView doc={doc} focus={focus} />
        </div>
        <AboutSourcesRail doc={doc} focus={focus} />
      </div>
    </div>
  )
}
