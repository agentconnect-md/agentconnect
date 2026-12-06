'use client'
/** Names each automatically paused hook on the agent's Integrations card, with why it stopped and a way to resume it. */
import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import type { HookDto } from '@/lib/api'

/** What a person calls the hook: its repository or account when it has one, otherwise its name. */
function hookLabel(hook: HookDto): string {
  return hook.repoFullName ?? hook.installationAccount ?? hook.name
}

export default function PausedHooksNotice({
  hooks,
  onResume
}: {
  hooks: HookDto[]
  onResume: (hook: HookDto) => Promise<void>
}) {
  const t = useTranslations('Agents.detail.integrations')
  const [busy, setBusy] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const paused = hooks.filter((hook) => hook.paused)
  if (paused.length === 0) return null

  const resume = async (hook: HookDto) => {
    setBusy(hook.id)
    setFailed(null)
    try {
      await onResume(hook)
    } catch {
      setFailed(hook.id)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex flex-col gap-2 border-b border-(--border-subtle) px-4 py-3">
      {paused.map((hook) => (
        <div
          key={hook.id}
          role="status"
          className="flex items-start gap-3 rounded-md bg-(--status-paused-soft) px-3 py-[10px]"
        >
          <span className="mt-[2px] flex-none text-(--status-paused)">
            <Icon name="triangle-exclamation-point" size={15} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-[2px]">
            <span className="font-sans text-[13px] font-semibold leading-normal">
              {t('pausedTitle', { name: hookLabel(hook) })}
            </span>
            <span className="font-sans text-[12px] font-normal leading-[1.5] text-(--text-secondary)">
              {hook.paused!.reason === 'session_start_failed'
                ? t('pausedStartFailures', { streak: hook.paused!.streak })
                : t('pausedOtherFailures', { streak: hook.paused!.streak, reason: hook.paused!.reason })}
              {hook.paused!.deliveries > 0 ? ` ${t('pausedSkipped', { count: hook.paused!.deliveries })}` : ''}{' '}
              {t('pausedNext')}
            </span>
            {failed === hook.id && (
              <span className="font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">
                {t('resumeFailed')}
              </span>
            )}
          </span>
          <Button
            variant="secondary"
            size="xs"
            className="flex-none"
            disabled={busy !== null}
            onClick={() => void resume(hook)}
          >
            {busy === hook.id ? t('resuming') : t('resume')}
          </Button>
        </div>
      ))}
    </div>
  )
}
