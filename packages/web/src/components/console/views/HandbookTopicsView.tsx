'use client'

// The Handbook's Topics page (organization-handbook.md §9.1), laid out as About is: the topic list, beside where the facts came from and what changed, with the learning switch in its head.

import { useEffect } from 'react'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import { fmtDate, listHandbookTopics } from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import { useCrumbSlot } from '@/components/console/Shell'
import { AboutSourcesRail, topicSources, useTopicsSummary } from '@/components/console/handbook'
import { HandbookChanges } from '@/components/console/HandbookChanges'
import { HandbookLearning } from '@/components/console/HandbookLearning'
import { HandbookTopics } from '@/components/console/HandbookTopics'

export default function HandbookTopicsView() {
  const t = useTranslations('Knowledge.handbook.topics')
  const th = useTranslations('Knowledge.handbook')
  const format = useFormatter()
  const { activeOrg } = useOrgs()
  const summary = useTopicsSummary()
  const topics = useSWR(consoleKeys.handbookTopics(activeOrg?.id), () => listHandbookTopics())
  const live = topics.data?.filter((topic) => !topic.archivedAt) ?? []
  const changedAt = live
    .map((topic) => topic.changedAt)
    .sort()
    .at(-1)

  // The mobile push bar reads the title from this slot.
  const { register: registerCrumb } = useCrumbSlot()
  const title = t('title')
  useEffect(() => {
    registerCrumb({ id: 'topics', title, status: '', statusLabel: '' })
    return () => registerCrumb(null)
  }, [registerCrumb, title])

  return (
    <div className="wrap max-desktop:p-4" data-handbook-topics-page>
      <div className="flex items-start gap-4 max-desktop:flex-col max-desktop:items-stretch max-desktop:gap-3">
        {/* The mobile push bar carries the title, so only the desktop renders it here. */}
        <div className="min-w-0 flex-1">
          <h1 className="ptitle hidden truncate desktop:block">{title}</h1>
          <p className="psub max-desktop:mt-0 max-desktop:block">{t('description')}</p>
        </div>
        <HandbookLearning />
      </div>
      <div className="mt-[9px] mb-5 flex flex-wrap items-center gap-x-3 gap-y-2 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
        {live.length > 0 && <span>{summary(live)}</span>}
        {changedAt && (
          <span title={fmtDate(changedAt)}>
            {th('updated', { when: format.relativeTime(new Date(changedAt), { now: Date.now() }) })}
          </span>
        )}
      </div>
      <div className="grid grid-cols-1 items-start gap-[18px] desktop:grid-cols-[minmax(0,1fr)_280px]">
        <HandbookTopics />
        <div className="flex min-w-0 flex-col gap-[18px]">
          <AboutSourcesRail doc={{ sources: topicSources(live) }} />
          <HandbookChanges />
        </div>
      </div>
    </div>
  )
}
