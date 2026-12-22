'use client'

import { useCallback, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ApiError, checkAgentRepository, type WorkspaceRepoCheckResultDto } from '@/lib/api'
import { SANDBOX_ASLEEP_CODE } from '@/components/console/workspace-tree'
import { Icon } from '@/components/ui'

export type RepositoryCheckState =
  'checking' | { result: WorkspaceRepoCheckResultDto } | { asleep: true } | { error: string }

export interface RepositoryChecks {
  /** The latest check held under `key`, if one was made. */
  of: (key: string) => RepositoryCheckState | undefined
  run: (key: string, repo?: string) => Promise<void>
}

/** Read-access checks made while the page is open. A key names the repository and its grant, so a changed grant drops its old answer. */
export function useRepositoryChecks(agentId: string): RepositoryChecks {
  const [states, setStates] = useState<Record<string, RepositoryCheckState>>({})
  const run = useCallback(
    async (key: string, repo?: string) => {
      const settle = (state: RepositoryCheckState) =>
        setStates((current) => ({ ...current, [`${agentId}:${key}`]: state }))
      settle('checking')
      try {
        settle({ result: await checkAgentRepository(agentId, repo) })
      } catch (e) {
        if (e instanceof ApiError && e.code === SANDBOX_ASLEEP_CODE) settle({ asleep: true })
        else settle({ error: e instanceof Error ? e.message : String(e) })
      }
    },
    [agentId]
  )
  return { of: (key) => states[`${agentId}:${key}`], run }
}

export function RepositoryCheckButton({
  state,
  name,
  onCheck
}: {
  state: RepositoryCheckState | undefined
  name: string
  onCheck: () => void
}) {
  const t = useTranslations('Agents.detail.workspace.check')
  const checking = state === 'checking'
  return (
    <button
      type="button"
      className={checking ? 'iconbtn pointer-events-none h-6 w-6 flex-none opacity-50' : 'iconbtn h-6 w-6 flex-none'}
      aria-label={t('actionFor', { name })}
      title={t('action')}
      disabled={checking}
      onClick={onCheck}
    >
      <Icon name={checking ? 'loader' : 'plug'} size={13} />
    </button>
  )
}

/** One check's outcome in words. The live region is always mounted, so a screen reader hears the result arrive. */
export function RepositoryCheckLine({
  state,
  className
}: {
  state: RepositoryCheckState | undefined
  className: string
}) {
  const t = useTranslations('Agents.detail.workspace.check')
  const view = (): { text: string; tone: string } | null => {
    if (state === undefined) return null
    if (state === 'checking') return { text: t('checking'), tone: 'text-(--text-tertiary)' }
    // A sandbox that is not running says nothing about the repository, so it is not shown as a failure.
    if ('asleep' in state) return { text: t('asleep'), tone: 'text-(--text-tertiary)' }
    if ('error' in state) return { text: t('error', { message: state.error }), tone: 'text-(--status-error)' }
    const { ok, credential, reason } = state.result
    if (ok) return { text: t(`ok.${credential ?? 'managed'}`), tone: 'text-(--text-tertiary)' }
    return { text: t(`reasons.${reason ?? 'failed'}`), tone: 'text-(--status-error)' }
  }
  const shown = view()
  return (
    <div role="status" data-testid="repository-check-line" className={shown ? className : undefined}>
      {shown && (
        <span className={`font-sans text-[11.5px] font-normal leading-normal ${shown.tone}`}>{shown.text}</span>
      )}
    </div>
  )
}
