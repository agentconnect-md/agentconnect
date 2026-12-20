'use client'

// One Handbook topic page (organization-handbook.md §6.5, §9): its facts by section with their sources and dates, what on it waits, its recent changes, and an owner's edit, pin, archive, remove and restore.

import { useState } from 'react'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import {
  ApiError,
  fmtDate,
  getHandbookTopic,
  pinHandbookTopic,
  restoreHandbookFact,
  retireHandbookFact,
  setOrganizationKnowledgeArchived,
  type HandbookRetiredFactDto
} from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import {
  AboutSourcesRail,
  SourceChip,
  TopicFactsView,
  factSourceOf,
  topicDocument
} from '@/components/console/handbook'
import { HandbookChanges, usePersonName, useRefreshHandbook } from '@/components/console/HandbookChanges'
import { HandbookTopicEditor } from '@/components/console/HandbookTopicEditor'
import { FoldRow, useNeedsPersonReasons } from '@/components/console/HandbookTopics'
import { topicNameBesideTitle } from '@/components/console/handbook-topic-text'
import { AgentVisibilityCell } from '@/components/console/VisibilityField'
import { LoadingState } from '@/components/marks'
import { Button, Icon } from '@/components/ui'

/** The facts that left the page, each with who removed it and a Restore; folded unless something waits on one. */
function RemovedFacts({
  facts,
  initiallyOpen,
  busy,
  onRestore
}: {
  facts: HandbookRetiredFactDto[]
  initiallyOpen: boolean
  busy: boolean
  onRestore?: (id: string) => void
}) {
  const t = useTranslations('Knowledge.handbook.topic')
  const person = usePersonName()
  const [open, setOpen] = useState(initiallyOpen)
  const removedBy = (fact: HandbookRetiredFactDto) =>
    fact.retiredBy?.kind === 'person'
      ? t('removedBy', { name: person(fact.retiredBy.userId) })
      : fact.retiredBy
        ? t('removedByEvidence')
        : null
  return (
    <div className="card overflow-hidden" data-removed-facts>
      <FoldRow
        open={open}
        label={t('removedFacts', { count: facts.length })}
        onToggle={() => setOpen((value) => !value)}
      />
      {open &&
        facts.map((fact) => (
          <div
            key={fact.id}
            className="flex items-start gap-3 border-b border-(--border-subtle) px-4 py-[10px] last:border-b-0"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="min-w-0 break-words font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
                  {fact.text}
                </span>
                <SourceChip source={factSourceOf(fact.source)} date={fact.date} />
              </div>
              <div className="mt-[3px] font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                {[removedBy(fact), fact.retiredAt ? fmtDate(fact.retiredAt) : null].filter(Boolean).join(' · ')}
              </div>
            </div>
            {onRestore && (
              <Button
                variant="secondary"
                size="xs"
                className="flex-none"
                disabled={busy}
                ariaLabel={t('restoreFact', { fact: fact.text })}
                onClick={() => onRestore(fact.id)}
              >
                {t('restore')}
              </Button>
            )}
          </div>
        ))}
    </div>
  )
}

export default function HandbookTopicView({ id }: { id: string }) {
  const t = useTranslations('Knowledge.handbook.topic')
  const tt = useTranslations('Knowledge.handbook.topics')
  const th = useTranslations('Knowledge.handbook')
  const format = useFormatter()
  const { activeOrg, myRole } = useOrgs()
  const reasons = useNeedsPersonReasons()
  const refresh = useRefreshHandbook()
  const [activeSource, setActiveSource] = useState<number | null>(null)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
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

  const owner = myRole === 'owner'
  const archived = topic.archivedAt !== null
  const doc = topicDocument(topic.facts)
  const focus = { active: activeSource, onActive: setActiveSource }
  // The name agents read the page by, shown only where the title does not already say it.
  const name = topicNameBesideTitle(topic)
  const needs = reasons(topic.needsPerson)

  // Each act is followed by a fresh read, refused or not: a refusal means the page is not what this view shows.
  const act = async (what: string, run: () => Promise<unknown>, refused?: string) => {
    if (busy) return
    setBusy(what)
    setError(null)
    try {
      await run()
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        // `refused` explains the act on a topic in use; one archived meanwhile refuses every act for that reason instead.
        const now = await page.mutate().catch(() => undefined)
        setError(refused && !now?.archivedAt ? refused : t('changed'))
      } else setError(cause instanceof Error ? cause.message : String(cause))
    }
    await refresh()
    setBusy(null)
  }
  const removal =
    owner && !archived
      ? {
          busy,
          onRemove: (factId: string) => void act(factId, () => retireHandbookFact(factId))
        }
      : undefined

  return (
    <div className="wrap max-desktop:p-4" data-handbook-topic>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
        {/* The mobile push bar carries the title, so only the desktop renders it here. */}
        <div className="hidden min-w-0 flex-1 items-center gap-[10px] desktop:flex">
          <h1 className="ptitle truncate">{topic.title}</h1>
          {name && (
            <span className="font-mono text-[12px] font-normal leading-normal text-(--text-tertiary)">{name}</span>
          )}
        </div>
        {owner && (
          <div className="flex flex-none flex-wrap items-center gap-2" data-topic-actions>
            {!archived && (
              <>
                <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => setEditing(true)}>
                  <Icon name="pencil" size={14} />
                  {th('edit')}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy !== null}
                  title={topic.pinned ? undefined : t('pinHint')}
                  onClick={() => void act('pin', () => pinHandbookTopic(topic.id, !topic.pinned), t('pinsFull'))}
                >
                  <Icon name={topic.pinned ? 'pin-off' : 'pin'} size={14} />
                  {topic.pinned ? t('unpin') : t('pin')}
                </Button>
              </>
            )}
            <Button
              variant="secondary"
              size="sm"
              disabled={busy !== null}
              onClick={() => void act('archive', () => setOrganizationKnowledgeArchived(topic.id, !archived))}
            >
              <Icon name={archived ? 'archive-arrow-up' : 'archive'} size={14} />
              {archived ? t('restore') : t('archive')}
            </Button>
          </div>
        )}
      </div>
      {topic.description && <p className="psub max-desktop:mt-3 max-desktop:block">{topic.description}</p>}
      <div className="mt-[9px] mb-5 flex flex-wrap items-center gap-x-3 gap-y-2 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
        {name && <span className="font-mono desktop:hidden">{name}</span>}
        {topic.pinned && (
          <span className="inline-flex items-center gap-1">
            <Icon name="pin" size={12} />
            {tt('pinned')}
          </span>
        )}
        <AgentVisibilityCell visibility={topic.visibility} readers={topic.readers} />
        <span title={fmtDate(topic.changedAt)}>
          {th('updated', { when: format.relativeTime(new Date(topic.changedAt), { now: Date.now() }) })}
        </span>
        {topic.waiting > 0 && <span title={t('waitingHint')}>{tt('waiting', { count: topic.waiting })}</span>}
      </div>
      {archived && (
        <div
          data-topic-archived-note
          className="mb-3 rounded-md bg-(--surface-sunken) px-3 py-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-secondary)"
        >
          {t('archivedNote')}
        </div>
      )}
      {!archived && needs.length > 0 && (
        <div
          data-topic-needs
          className="mb-3 flex flex-col gap-1 rounded-md bg-(--status-paused-soft) px-3 py-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-primary)"
        >
          {needs.map((reason) => (
            <span key={reason}>{reason}</span>
          ))}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="mb-3 rounded-md bg-(--status-error-soft) px-3 py-2 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)"
        >
          {error}
        </div>
      )}
      {/* Sources follow the facts on a phone and stand beside them on a desktop. */}
      <div className="grid grid-cols-1 items-start gap-[18px] desktop:grid-cols-[minmax(0,1fr)_280px] desktop:grid-rows-[auto_1fr]">
        <div className="card min-w-0 overflow-hidden px-5 py-4">
          <TopicFactsView doc={doc} focus={focus} {...(removal ? { removal } : {})} />
        </div>
        {doc.sources.length > 0 && (
          <div className="min-w-0 desktop:col-start-2 desktop:row-span-2 desktop:row-start-1">
            <AboutSourcesRail doc={doc} focus={focus} />
          </div>
        )}
        <div className="flex min-w-0 flex-col gap-[18px] empty:hidden desktop:col-start-1 desktop:row-start-2">
          {owner && topic.retiredFacts.length > 0 && (
            <RemovedFacts
              facts={topic.retiredFacts}
              initiallyOpen={topic.needsPerson.waitingOnRetired > 0}
              busy={busy !== null}
              {...(archived
                ? {}
                : { onRestore: (factId: string) => void act(factId, () => restoreHandbookFact(factId)) })}
            />
          )}
          <HandbookChanges topicId={topic.id} stamp={`${topic.currentRevision}:${topic.archivedAt ?? ''}`} />
        </div>
      </div>
      {editing && <HandbookTopicEditor topic={topic} onClose={() => setEditing(false)} onSaved={refresh} />}
    </div>
  )
}
