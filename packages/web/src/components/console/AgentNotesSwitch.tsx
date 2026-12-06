'use client'

// An agent's notes setting (notes.md §6), shown only when one of its bots has a conversation archive.

import { useState } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import type { NotesQuietMinutes } from '@/lib/api'
import type { Agent } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { NOTES_QUIET_MINUTES } from '@/lib/notes'
import { botsHaveConversationArchive } from '@/components/console/platforms/registry'
import { Toggle } from '@/components/ui'

type Bot = { botId: string; platform: string }

/** Whether any of the agent's bots has an archive; undefined while it is being asked. */
export function useAgentHasArchive(bots: readonly Bot[]): boolean | undefined {
  const { activeOrg } = useOrgs()
  const ids = bots.map((b) => `${b.platform}:${b.botId}`).sort()
  const { data } = useSWR(
    activeOrg && ids.length > 0 ? ['console', activeOrg.id, 'agent-archives', ...ids] : null,
    () => botsHaveConversationArchive(bots, activeOrg!.id),
    { revalidateOnFocus: false }
  )
  return ids.length === 0 ? false : data
}

export function AgentNotesSwitch({
  agent,
  bots
}: {
  agent: Pick<Agent, 'id' | 'canEdit' | 'notes'>
  bots: readonly Bot[]
}) {
  const t = useTranslations('Agents.detail.notes')
  const { updateAgent } = useConsoleData()
  const hasArchive = useAgentHasArchive(bots)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const notes = agent.notes
  if (!hasArchive || !notes) return null

  const save = async (patch: { enabled?: boolean; quietMinutes?: NotesQuietMinutes }) => {
    setBusy(true)
    setError(null)
    try {
      await updateAgent(agent.id, { notes: patch })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card overflow-hidden max-desktop:rounded-lg" data-agent-notes>
      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <span className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">{t('title')}</span>
        {agent.canEdit ? (
          <Toggle
            checked={notes.enabled}
            disabled={busy}
            ariaLabel={t('title')}
            onChange={(enabled) => void save({ enabled })}
          />
        ) : (
          <span
            className={
              notes.enabled
                ? 'badge bg-(--brand-soft) text-(--brand-soft-text)'
                : 'badge bg-(--surface-active) text-(--text-tertiary)'
            }
          >
            {notes.enabled ? t('on') : t('off')}
          </span>
        )}
      </div>
      {notes.enabled && (
        <div className="flex items-center justify-between gap-4 border-t border-(--border-subtle) px-4 py-3">
          <label
            htmlFor={`agent-notes-quiet-${agent.id}`}
            className="font-sans text-[13px] font-normal leading-normal text-(--text-secondary)"
          >
            {t('quiet')}
          </label>
          {agent.canEdit ? (
            <select
              id={`agent-notes-quiet-${agent.id}`}
              className="inp w-auto"
              value={notes.quietMinutes}
              disabled={busy}
              onChange={(e) => void save({ quietMinutes: Number(e.target.value) as NotesQuietMinutes })}
            >
              {NOTES_QUIET_MINUTES.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {t(`minutes.${minutes}`)}
                </option>
              ))}
            </select>
          ) : (
            <span id={`agent-notes-quiet-${agent.id}`} className="font-sans text-[13px] text-(--text-primary)">
              {t(`minutes.${notes.quietMinutes}`)}
            </span>
          )}
        </div>
      )}
      {error && (
        <div
          className="border-t border-(--border-subtle) px-4 py-2 font-sans text-[12px] font-normal leading-normal text-(--status-error)"
          role="alert"
        >
          {error}
        </div>
      )}
    </div>
  )
}
