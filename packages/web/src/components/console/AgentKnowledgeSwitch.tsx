'use client'

// Whether an agent's knowledge suggestions are published without review (organization-knowledge.md §16.2): an owner's control, everyone else's state.

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { useConsoleData } from '@/lib/data-context'
import { agentLabel, type Agent } from '@/lib/data'
import { useOrgs } from '@/lib/org-context'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { Toggle } from '@/components/ui'

export function AgentKnowledgeSwitch({
  agent
}: {
  agent: Pick<Agent, 'id' | 'name' | 'displayName' | 'autoPublishKnowledge'>
}) {
  const t = useTranslations('Agents.detail.knowledge')
  const { myRole } = useOrgs()
  const { updateAgent } = useConsoleData()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const on = agent.autoPublishKnowledge
  const name = agentLabel(agent)

  const save = async (next: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await updateAgent(agent.id, { autoPublishKnowledge: next })
      setConfirming(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card overflow-hidden max-desktop:rounded-lg" data-knowledge-auto-publish>
      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <span className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
          {t('autoPublish')}
        </span>
        {myRole === 'owner' ? (
          <Toggle
            checked={on}
            disabled={busy}
            ariaLabel={t('autoPublish')}
            onChange={(next) => (next ? setConfirming(true) : void save(false))}
          />
        ) : (
          <span
            className={
              on
                ? 'badge bg-(--brand-soft) text-(--brand-soft-text)'
                : 'badge bg-(--surface-active) text-(--text-tertiary)'
            }
          >
            {on ? t('on') : t('off')}
          </span>
        )}
      </div>
      {error && !confirming && (
        <div
          className="border-t border-(--border-subtle) px-4 py-2 font-sans text-[12px] font-normal leading-normal text-(--status-error)"
          role="alert"
        >
          {error}
        </div>
      )}
      {confirming && (
        <ConfirmationDialog
          title={t('autoPublishConfirmTitle', { name })}
          confirmLabel={t('autoPublishConfirm')}
          busy={busy}
          busyLabel={t('saving')}
          error={error}
          onConfirm={() => void save(true)}
          onClose={() => {
            if (busy) return
            setConfirming(false)
            setError(null)
          }}
        >
          {t('autoPublishConfirmBody', { name })}
        </ConfirmationDialog>
      )}
    </div>
  )
}
