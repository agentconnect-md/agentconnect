'use client'

// Recent changes (organization-handbook.md §9.1): what happened to the topic pages, newest first, with an undo where an automatic change is still in place.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useSWRConfig } from 'swr'
import useSWRInfinite from 'swr/infinite'
import { useFormatter, useTranslations } from 'next-intl'
import {
  ApiError,
  fmtDate,
  listHandbookChanges,
  undoHandbookChange,
  type HandbookChangeDto,
  type HandbookChangeListDto
} from '@/lib/api'
import { agentLabel } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'
import { SourceChip, factSourceOf } from '@/components/console/handbook'
import { Button } from '@/components/ui'

const PAGE_SIZE = 10
const HANDBOOK_RESOURCES = ['handbook-topics', 'handbook-topic', 'handbook-map']

/** Reads the topic list, every open topic page and every map again, after an act that changed one of them. */
export function useRefreshHandbook(): () => Promise<unknown> {
  const { mutate } = useSWRConfig()
  return useCallback(
    () => mutate((key) => Array.isArray(key) && key[0] === 'console' && HANDBOOK_RESOURCES.includes(key[2])),
    [mutate]
  )
}

/** A person's name as the console says it: "You" for the viewer, the member's name or email, else a plain word. */
export function usePersonName(): (userId: string | null) => string {
  const t = useTranslations('Knowledge.handbook.changes')
  const { members } = useConsoleData()
  return (userId) => {
    const member = members.find((candidate) => candidate.userId === userId)
    if (member?.isCurrentUser) return t('you')
    return member?.name ?? member?.email ?? t('someone')
  }
}

/** Whose act a change was: a person, or the automation with what it rested on and the agent that submitted it. */
function useActorLine(): (change: HandbookChangeDto) => string {
  const t = useTranslations('Knowledge.handbook.changes')
  const { agents } = useConsoleData()
  const person = usePersonName()
  return (change) => {
    if (change.actor.kind === 'person') {
      const name = person(change.actor.userId)
      return change.undoes ? t('undoBy', { name }) : t('byPerson', { name })
    }
    const { stated, witnesses, privateShares, observed = 0, leads = 0 } = change.actor.evidence
    const agent = agents.find((candidate) => candidate.id === (change.actor as { agentId: string | null }).agentId)
    return [
      t('automatic'),
      stated > 0 ? t('stated') : null,
      witnesses > 0 ? t('witnesses', { count: witnesses }) : null,
      privateShares > 0 ? t('privateShares', { count: privateShares }) : null,
      observed > 0 ? t('observed', { count: observed }) : null,
      leads > 0 ? t('leads', { count: leads }) : null,
      agent ? t('via', { name: agentLabel(agent) }) : null
    ]
      .filter(Boolean)
      .join(' · ')
  }
}

type Note = { id: string; kind: 'gone' } | { id: string; kind: 'error'; message: string }

function ChangeRow({
  change,
  showTopic,
  canUndo,
  busy,
  note,
  onUndo
}: {
  change: HandbookChangeDto
  showTopic: boolean
  canUndo: boolean
  busy: boolean
  note: Note | undefined
  onUndo: () => void
}) {
  const t = useTranslations('Knowledge.handbook.changes')
  const format = useFormatter()
  const { orgPath } = useOrgs()
  const actor = useActorLine()
  return (
    <div data-handbook-change={change.id} className="border-b border-(--border-subtle) px-4 py-[10px] last:border-b-0">
      {/* Undo stands beside the change on a phone and under it in a desktop's narrow rail. */}
      <div className="flex items-start gap-3 desktop:flex-col desktop:gap-2">
        <div className={change.undone ? 'min-w-0 flex-1 opacity-60' : 'min-w-0 flex-1'}>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-[2px] font-sans text-[13px] leading-normal">
            <span className="font-semibold text-(--text-primary)">{t(`kinds.${change.kind}`)}</span>
            {showTopic && (
              <Link className="lnk min-w-0 truncate" href={orgPath(`/knowledge/${change.topic.id}`)}>
                {change.topic.title}
              </Link>
            )}
            {change.undone && (
              <span className="badge flex-none bg-(--surface-active) text-[9.5px] text-(--text-tertiary)">
                {t('undone')}
              </span>
            )}
          </div>
          {change.fact && (
            <div className="mt-[3px] flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="line-clamp-2 min-w-0 break-words font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
                {change.fact.text}
              </span>
              <SourceChip source={factSourceOf(change.fact.source)} date={change.fact.date} />
            </div>
          )}
          <div className="mt-[3px] font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
            {actor(change)} ·&#32;
            <span title={fmtDate(change.at)}>{format.relativeTime(new Date(change.at), { now: Date.now() })}</span>
          </div>
        </div>
        {canUndo && change.undoable && (
          <Button variant="secondary" size="xs" className="flex-none" disabled={busy} onClick={onUndo}>
            {busy ? t('undoing') : t('undo')}
          </Button>
        )}
      </div>
      {note && (
        <div
          role={note.kind === 'error' ? 'alert' : 'status'}
          className={
            note.kind === 'error'
              ? 'mt-2 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)'
              : 'mt-2 font-sans text-[12px] font-normal leading-[1.5] text-(--text-secondary)'
          }
        >
          {note.kind === 'error' ? note.message : t('undoGone')}
        </div>
      )}
    </div>
  )
}

/** The card; `topicId` narrows it to one topic, and `stamp` is anything that changes when that topic does. Nothing is drawn while there is no change to list. */
export function HandbookChanges({ topicId, stamp }: { topicId?: string; stamp?: string }) {
  const t = useTranslations('Knowledge.handbook.changes')
  const { activeOrg, myRole } = useOrgs()
  const refresh = useRefreshHandbook()
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<Note | null>(null)
  const read = useSWRInfinite<HandbookChangeListDto>(
    (_index, previous: HandbookChangeListDto | null) =>
      previous && (!previous.more || !previous.cursor)
        ? null
        : consoleKeys.handbookChanges(activeOrg?.id, topicId ?? '', previous?.cursor ?? ''),
    ([, , , topic, cursor]: readonly [string, string, string, string, string]) =>
      listHandbookChanges({ limit: PAGE_SIZE, ...(topic ? { topicId: topic } : {}), ...(cursor ? { cursor } : {}) })
  )
  // An act elsewhere on the page wrote a change this list has not read yet.
  const { mutate } = read
  useEffect(() => {
    if (stamp !== undefined) void mutate()
  }, [stamp, mutate])

  const pages = read.data ?? []
  const items = pages.flatMap((page) => page.items)
  const more = pages[pages.length - 1]?.more ?? false
  const loadingOlder = read.isValidating && read.size > pages.length
  if (items.length === 0) return null

  const undo = async (change: HandbookChangeDto) => {
    if (busy) return
    setBusy(change.id)
    setNote(null)
    try {
      await undoHandbookChange(change.id)
    } catch (cause) {
      // Something changed the line after this change: the list is read again and the row says why it lost its Undo.
      if (cause instanceof ApiError && cause.status === 409) setNote({ id: change.id, kind: 'gone' })
      else setNote({ id: change.id, kind: 'error', message: cause instanceof Error ? cause.message : String(cause) })
    }
    await Promise.allSettled([read.mutate(), refresh()])
    setBusy(null)
  }

  return (
    <div className="card overflow-hidden" data-handbook-changes>
      <div className="cardhead">
        <span className="cardtitle">{t('title')}</span>
      </div>
      {items.map((change) => (
        <ChangeRow
          key={change.id}
          change={change}
          showTopic={!topicId}
          canUndo={myRole === 'owner'}
          busy={busy === change.id}
          note={note?.id === change.id ? note : undefined}
          onUndo={() => void undo(change)}
        />
      ))}
      {more && (
        <div className="px-4 py-2">
          <Button variant="ghost" size="xs" disabled={loadingOlder} onClick={() => void read.setSize(pages.length + 1)}>
            {loadingOlder ? t('loadingOlder') : t('older')}
          </Button>
        </div>
      )}
    </div>
  )
}
