'use client'

// An agent's knowledge settings on its Memory tab (organization-knowledge.md §17, §16.2): which entries it reads, and whether its suggestions skip review.

import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { listOrganizationKnowledge, type OrganizationKnowledgeDto } from '@/lib/api'
import type { Agent, AgentKnowledgeScope } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import { isRecordKind, RECORD_KINDS, useRecordName, useRecordSummary } from '@/components/console/handbook'
import { AgentKnowledgeSwitch } from '@/components/console/AgentKnowledgeSwitch'
import { LoadingState } from '@/components/marks'

type Choice = { scope: AgentKnowledgeScope; ids: string[] }

const segOn =
  'flex cursor-pointer items-center justify-center rounded-[5px] border-0 bg-(--surface-card) px-3 font-sans text-[12.5px] font-semibold leading-normal text-(--text-primary) shadow-(--shadow-xs) disabled:cursor-default'
const segOff =
  'flex cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent px-3 font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary) disabled:cursor-default'

/** The entries a choice can name: every one all agents read, the Handbook's first, then the Library by title. */
export function choosableEntries(entries: readonly OrganizationKnowledgeDto[]): OrganizationKnowledgeDto[] {
  const rank = (entry: OrganizationKnowledgeDto) => (isRecordKind(entry.kind) ? RECORD_KINDS.indexOf(entry.kind) : 3)
  return entries
    .filter((entry) => entry.visibility === 'all')
    .sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title))
}

export function AgentKnowledgeCard({
  agent,
  canEdit
}: {
  agent: Pick<
    Agent,
    'id' | 'name' | 'displayName' | 'autoPublishKnowledge' | 'knowledgeScope' | 'knowledgeEntryIds' | 'assistantMode'
  >
  canEdit: boolean
}) {
  const t = useTranslations('Agents.detail.knowledge')
  const { activeOrg, orgPath } = useOrgs()
  const { updateAgent } = useConsoleData()
  const recordName = useRecordName()
  const recordSummary = useRecordSummary()
  const [pending, setPending] = useState<Choice | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A saved choice shows until the refreshed agent carries it.
  useEffect(() => setPending(null), [agent.knowledgeScope, agent.knowledgeEntryIds])

  const assistant = agent.assistantMode?.enabled === true
  const shown: Choice = assistant
    ? { scope: 'all', ids: [] }
    : (pending ?? { scope: agent.knowledgeScope, ids: agent.knowledgeEntryIds })
  const library = useSWR(
    shown.scope === 'selected' ? consoleKeys.organizationKnowledge(activeOrg?.id, false) : null,
    () => listOrganizationKnowledge(false)
  )
  const entries = useMemo(() => choosableEntries(library.data ?? []), [library.data])
  const chosen = new Set(shown.ids)
  const editable = canEdit && !assistant

  const save = async (next: Choice) => {
    setPending(next)
    setBusy(true)
    setError(null)
    try {
      await updateAgent(agent.id, { knowledgeScope: next.scope, knowledgeEntryIds: next.ids })
    } catch (cause) {
      setPending(null)
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }
  // The chosen entries stay stored under All, so switching back restores them.
  const pick = (scope: AgentKnowledgeScope) => {
    if (scope !== shown.scope) void save({ scope, ids: shown.ids })
  }
  const toggle = (id: string) =>
    void save({
      scope: 'selected',
      ids: chosen.has(id) ? shown.ids.filter((other) => other !== id) : [...shown.ids, id]
    })
  const label = (scope: AgentKnowledgeScope) => (scope === 'all' ? t('allKnowledge') : t('chosenEntries'))
  const nameOf = (entry: OrganizationKnowledgeDto) => (isRecordKind(entry.kind) ? recordName(entry.kind) : entry.title)
  const summaryOf = (entry: OrganizationKnowledgeDto) =>
    isRecordKind(entry.kind) ? recordSummary(entry.kind, entry.content) : entry.summary
  const listed = editable ? entries : entries.filter((entry) => chosen.has(entry.id))

  return (
    <div className="card overflow-hidden max-desktop:rounded-lg" data-agent-knowledge>
      <div className="cardhead justify-between">
        <span className="cardtitle">{t('title')}</span>
        <Link className="lnk text-[12px]" href={orgPath('/knowledge')}>
          {t('openKnowledge')}
        </Link>
      </div>
      <div className="flex items-center justify-between gap-4 border-b border-(--border-subtle) px-4 py-3">
        <span className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">{t('reads')}</span>
        {editable ? (
          <RadioGroup
            value={shown.scope}
            orientation="horizontal"
            className="flex h-7 flex-none gap-[2px] rounded-[7px] border border-(--border-subtle) bg-(--surface-sunken) p-[3px]"
            aria-label={t('reads')}
          >
            {(['all', 'selected'] as const).map((scope) => (
              <RadioItem
                value={scope}
                key={scope}
                disabled={busy}
                onClick={() => pick(scope)}
                className={shown.scope === scope ? segOn : segOff}
              >
                {label(scope)}
              </RadioItem>
            ))}
          </RadioGroup>
        ) : (
          <span
            title={assistant ? t('assistantReadsAll') : undefined}
            className="font-sans text-[12.5px] font-semibold leading-normal text-(--text-secondary)"
          >
            {label(shown.scope)}
          </span>
        )}
      </div>
      {error && (
        <div
          className="border-b border-(--border-subtle) px-4 py-2 font-sans text-[12px] font-normal leading-normal text-(--status-error)"
          role="alert"
        >
          {error}
        </div>
      )}
      {shown.scope === 'selected' &&
        (library.isLoading && !library.data ? (
          <div className="border-b border-(--border-subtle)">
            <LoadingState size={20} padding={16} />
          </div>
        ) : listed.length === 0 ? (
          <div className="border-b border-(--border-subtle) px-4 py-3 font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)">
            {editable ? t('noEntries') : t('noneChosen')}
          </div>
        ) : (
          <div className="max-h-[360px] overflow-y-auto border-b border-(--border-subtle)" data-knowledge-entries>
            {listed.map((entry) => (
              <label
                key={entry.id}
                className={
                  editable
                    ? 'row click grid-cols-[auto_minmax(0,1fr)] gap-3 last:border-b-0'
                    : 'row grid-cols-1 gap-1 last:border-b-0'
                }
              >
                {editable && (
                  <input
                    type="checkbox"
                    checked={chosen.has(entry.id)}
                    disabled={busy}
                    onChange={() => toggle(entry.id)}
                  />
                )}
                <span className="min-w-0">
                  <span className="block truncate font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
                    {nameOf(entry)}
                  </span>
                  {summaryOf(entry) && (
                    <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
                      {summaryOf(entry)}
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
        ))}
      <AgentKnowledgeSwitch agent={agent} />
    </div>
  )
}
