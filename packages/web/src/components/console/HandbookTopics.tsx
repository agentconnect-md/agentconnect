'use client'

// The Handbook's Topics group (organization-handbook.md §9.1, §9.2): the topic list, and the same list as one agent's map with its cut-off.

import { Fragment, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import { fmtDate, listHandbookTopics, renderHandbookMap, type HandbookMapDto, type HandbookTopicDto } from '@/lib/api'
import { agentLabel, type Agent } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import { useIsMobile } from '@/lib/use-is-mobile'
import { AgentIconView } from '@/components/marks'
import { Button, Icon } from '@/components/ui'
import { Dialog, DialogHeader } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'

const GRID = 'grid-cols-1 desktop:grid-cols-[minmax(0,1fr)_88px_104px] gap-x-3 gap-y-1'

/** One topic: its name and the line the map shows, a marker only when a line is disputed, its fact count and last change. */
function TopicRow({ topic }: { topic: HandbookTopicDto }) {
  const t = useTranslations('Knowledge.handbook.topics')
  const { orgPath } = useOrgs()
  const facts = t('facts', { count: topic.factCount })
  return (
    <Link href={orgPath(`/knowledge/${topic.id}`)} className={`row click ${GRID}`}>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
            {topic.title}
          </span>
          {topic.disputedCount > 0 && (
            <span className="badge flex-none bg-(--status-paused-soft) text-[9.5px] text-(--status-paused)">
              {t('disputed', { count: topic.disputedCount })}
            </span>
          )}
        </div>
        {topic.description && (
          <div className="truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
            {topic.description}
          </div>
        )}
      </div>
      <span className="font-sans text-[11px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
        {facts} · {fmtDate(topic.changedAt)}
      </span>
      <span className="hidden font-sans text-[12px] font-normal leading-normal text-(--text-secondary) desktop:inline">
        {facts}
      </span>
      <span className="hidden font-sans text-[12px] font-normal leading-normal text-(--text-secondary) desktop:inline">
        {fmtDate(topic.changedAt)}
      </span>
    </Link>
  )
}

/** Where one reader's budget runs out: what it used above the rule, and below it what that leaves to search. */
function CutOff({ map }: { map: HandbookMapDto }) {
  const t = useTranslations('Knowledge.handbook.topics')
  const format = useFormatter()
  // Rounded down, so a map just under its budget never reads as having reached it.
  const kb = (bytes: number) => format.number(Math.floor((bytes / 1024) * 10) / 10, { maximumFractionDigits: 1 })
  const label = 'font-sans text-[11px] font-medium leading-normal text-(--text-tertiary)'
  return (
    <div
      role="separator"
      data-map-cutoff
      className="border-b border-(--border-subtle) bg-(--surface-app) px-4 py-2 last:border-b-0"
    >
      <div className={label}>{t('inContext', { used: kb(map.bytes), budget: kb(map.budgetBytes) })}</div>
      {map.shown < map.topics.length && (
        <>
          <div className="my-[6px] border-t border-(--border-strong)" />
          <div className={label}>{t('searchOnly')}</div>
        </>
      )}
    </div>
  )
}

function ReaderFace({ agent }: { agent: Agent | undefined }) {
  const t = useTranslations('Knowledge.handbook.topics')
  return agent ? (
    <>
      <span className="av h-4 w-4 flex-none rounded-xs">
        <AgentIconView icon={agent.icon} runtime={agent.runtime} size={16} />
      </span>
      <span className="lbl">{agentLabel(agent)}</span>
    </>
  ) : (
    <>
      <Icon name="eye" size={13} color="var(--text-tertiary)" className="flex-none" />
      <span className="lbl">{t('reader')}</span>
    </>
  )
}

/** Picks the agent whose map the list shows, or none: a dropdown, and a sheet on a phone. */
function ReaderPicker({
  agents,
  reader,
  onPick
}: {
  agents: Agent[]
  reader: Agent | undefined
  onPick: (agentId: string) => void
}) {
  const t = useTranslations('Knowledge.handbook.topics')
  const isMobile = useIsMobile()
  const [sheet, setSheet] = useState(false)
  const options = [
    { value: '', label: t('allAgents'), agent: undefined as Agent | undefined },
    ...agents.map((agent) => ({ value: agent.id, label: agentLabel(agent), agent }))
  ]
  const row = (option: (typeof options)[number], selected: boolean) => (
    <>
      {option.agent ? (
        <span className="av h-[22px] w-[22px] flex-none rounded-sm">
          <AgentIconView icon={option.agent.icon} runtime={option.agent.runtime} size={22} />
        </span>
      ) : (
        <span className="flex h-[22px] w-[22px] flex-none items-center justify-center">
          <Icon name="globe" size={15} color="var(--text-tertiary)" />
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-left">{option.label}</span>
      {selected && <Icon name="check" size={16} color="var(--brand)" className="flex-none" />}
    </>
  )
  if (isMobile)
    return (
      <>
        <button
          type="button"
          className="selbtn h-7 min-w-0"
          aria-label={t('reader')}
          aria-haspopup="dialog"
          onClick={() => setSheet(true)}
        >
          <ReaderFace agent={reader} />
        </button>
        {sheet && (
          <Dialog onClose={() => setSheet(false)} dismissOnBackdrop data-reader-sheet="">
            <DialogHeader>{t('reader')}</DialogHeader>
            <div className="modalbody flex flex-col gap-[2px] p-2">
              {options.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className="dmi min-h-11"
                  aria-pressed={option.value === (reader?.id ?? '')}
                  onClick={() => {
                    setSheet(false)
                    onPick(option.value)
                  }}
                >
                  {row(option, option.value === (reader?.id ?? ''))}
                </button>
              ))}
            </div>
          </Dialog>
        )}
      </>
    )
  return (
    <Select
      ariaLabel={t('reader')}
      value={reader?.id ?? ''}
      options={options}
      onChange={onPick}
      align="end"
      width={260}
      searchable={agents.length > 8}
      searchPlaceholder={t('searchAgents')}
      optionClassName="min-h-9 gap-[9px] rounded-md px-2 py-[5px] font-sans text-[13px] font-medium leading-normal"
      trigger={(props, open) => (
        <button {...props} aria-label={t('reader')} className={open ? 'selbtn on h-7 min-w-0' : 'selbtn h-7 min-w-0'}>
          <ReaderFace agent={reader} />
        </button>
      )}
      renderOption={row}
    />
  )
}

/** The Topics group; an organization with no topic page shows none of it. */
export function HandbookTopics() {
  const t = useTranslations('Knowledge.handbook.topics')
  const { activeOrg, orgPath } = useOrgs()
  const { agents } = useConsoleData()
  const router = useRouter()
  const search = useSearchParams()
  const [textOpen, setTextOpen] = useState(false)
  const topics = useSWR(consoleKeys.handbookTopics(activeOrg?.id), () => listHandbookTopics())
  const reader = agents.find((agent) => agent.id === search.get('reader'))
  const map = useSWR(
    reader && topics.data?.length ? consoleKeys.handbookMap(activeOrg?.id, reader.id) : null,
    ([, , , agentId]) => renderHandbookMap(agentId)
  )
  if (!topics.data?.length) return null

  const pick = (agentId: string) => {
    const next = new URLSearchParams(search.toString())
    if (agentId) next.set('reader', agentId)
    else next.delete('reader')
    const query = next.toString()
    router.replace(orgPath(`/knowledge${query ? `?${query}` : ''}`), { scroll: false })
  }
  // Until the reader's map arrives the list keeps the organization's order, with no cut-off.
  const mapped = reader ? map.data : undefined
  const rows: HandbookTopicDto[] = mapped ? mapped.topics : topics.data
  const error = reader && map.error instanceof Error ? map.error.message : null

  return (
    <div className="card mt-3 overflow-hidden" data-handbook-topics>
      <div className="cardhead justify-between">
        <span className="cardtitle">{t('title')}</span>
        <div className="flex min-w-0 items-center gap-2">
          {reader && mapped?.text && (
            <Button variant="ghost" size="xs" onClick={() => setTextOpen(true)}>
              {t('viewText')}
            </Button>
          )}
          <ReaderPicker agents={agents} reader={reader} onPick={pick} />
        </div>
      </div>
      {error ? (
        <div className="flex items-center gap-2 px-4 py-4 font-sans text-[13px] font-normal leading-normal text-(--text-tertiary)">
          <Icon name="triangle-exclamation-point" size={16} />
          {error}
        </div>
      ) : mapped && rows.length === 0 ? (
        <div className="px-4 py-4 font-sans text-[13px] font-normal leading-normal text-(--text-tertiary)">
          {t('noneReadable')}
        </div>
      ) : (
        <>
          {rows.map((topic, at) => (
            <Fragment key={topic.id}>
              {mapped && at === mapped.shown && <CutOff map={mapped} />}
              <TopicRow topic={topic} />
            </Fragment>
          ))}
          {mapped && mapped.shown === rows.length && <CutOff map={mapped} />}
        </>
      )}
      {textOpen && reader && mapped && (
        <Dialog onClose={() => setTextOpen(false)} dismissOnBackdrop className="max-w-[720px]">
          <DialogHeader>{t('textTitle', { name: agentLabel(reader) })}</DialogHeader>
          <div className="modalbody">
            <pre
              data-map-text
              className="m-0 whitespace-pre-wrap break-words font-mono text-[12px] font-normal leading-[1.6] text-(--text-primary)"
            >
              {mapped.text}
            </pre>
          </div>
        </Dialog>
      )}
    </div>
  )
}
