'use client'

// The "Target integration" picker shared by schedules and webhooks: which of the agent's channels a run posts to.
import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Field } from '@/components/ui/Field'
import { Icon } from '@/components/ui'
import { PlatformMark } from '@/components/marks'
import { chatRoomSigil } from '@/lib/platform-labels'
import { useConsoleData } from '@/lib/data-context'
import { displayRow } from '@/components/console/IntegrationChannelList'
import { useUnnamedLabel } from '@/components/console/platforms/unnamed-label'

/** Which integration's bot posts the run, and where; no channel means a headless run that stays in the session. */
export interface Target {
  integrationId?: string
  channel?: string
  // §6.8 open id: the anchor integration's real platform.
  platform: string
}

/** Headless: no channel; the platform is a legacy sentinel the CP defaults anyway. */
export const HEADLESS: Target = { platform: 'slack' }

export interface TargetOption {
  value: string
  label: string
  integrationId: string
  channelId: string
  channelName: string
  platform: string
  sharedOwner: boolean
}

/** A stored row's target (a cron or a hook), or headless when it has no channel. */
export function storedTarget(row?: {
  targetChannel?: string | null
  targetPlatform?: string | null
  targetIntegrationId?: string | null
}): Target {
  if (!row?.targetChannel) return HEADLESS
  return {
    channel: row.targetChannel,
    platform: row.targetPlatform ?? 'slack',
    ...(row.targetIntegrationId ? { integrationId: row.targetIntegrationId } : {})
  }
}

/** The agent's channels a run can post to, one per platform channel, preferring a shared bot's explicit owner. */
export function useTargetOptions(agentId: string): TargetOption[] {
  const { integrations } = useConsoleData()
  const unnamedLabel = useUnnamedLabel()
  const candidates = integrations
    .filter((i) => i.id && i.agentId === agentId)
    .flatMap((i) =>
      i.channels
        .filter((ch) => !i.shareable || ch.agentId === agentId)
        .map((stored) => displayRow(stored, i.platform, unnamedLabel))
        .map((ch) => ({
          value: `${i.id}|${ch.channelId}`,
          label: `${chatRoomSigil(i.platform)}${ch.name}`,
          integrationId: i.id!,
          channelId: ch.channelId,
          channelName: ch.name,
          platform: i.platform,
          sharedOwner: !!i.shareable
        }))
    )
  return [
    ...candidates
      .reduce((byChannel, option) => {
        const key = `${option.platform}:${option.channelId}`
        const existing = byChannel.get(key)
        if (!existing || (option.sharedOwner && !existing.sharedOwner)) byChannel.set(key, option)
        return byChannel
      }, new Map<string, TargetOption>())
      .values()
  ]
}

/** Exact integration+channel; only a legacy channel-only target falls back by channel; undefined keeps it as "(current)". */
export function resolveTargetOption(target: Target, options: TargetOption[]): TargetOption | undefined {
  if (!target.channel) return undefined
  if (target.integrationId)
    return options.find((o) => o.channelId === target.channel && o.integrationId === target.integrationId)
  return options.find((o) => o.channelId === target.channel && o.platform === target.platform)
}

/** The target fields a save sends; a channel-only legacy match adopts its option's integration. */
export function targetInput(
  target: Target,
  options: TargetOption[] = []
): { targetPlatform: string; targetChannel?: string; targetIntegrationId?: string } {
  const opt = resolveTargetOption(target, options)
  const eff = opt ? { integrationId: opt.integrationId, channel: opt.channelId, platform: opt.platform } : target
  return {
    targetPlatform: eff.platform,
    ...(eff.channel ? { targetChannel: eff.channel } : {}),
    ...(eff.channel && eff.integrationId ? { targetIntegrationId: eff.integrationId } : {})
  }
}

export function TargetChannelField({
  agentId,
  value,
  onChange,
  hint,
  className
}: {
  agentId: string
  value: Target
  onChange: (target: Target) => void
  hint?: ReactNode
  className?: string
}) {
  const t = useTranslations('Crons.dialog')
  const options = useTargetOptions(agentId)
  const selectedOpt = resolveTargetOption(value, options)
  const selectValue = value.channel ? (selectedOpt?.value ?? 'current') : ''
  const pick = (next: string) => {
    if (next === '') return onChange(HEADLESS)
    if (next === 'current') return // the preserved stale target, unchanged
    const opt = options.find((o) => o.value === next)
    if (opt) onChange({ integrationId: opt.integrationId, channel: opt.channelId, platform: opt.platform })
  }
  return (
    <Field
      label={
        <>
          {t('targetIntegration')}{' '}
          <span className="font-normal tracking-normal normal-case text-(--text-tertiary)">— {t('optional')}</span>
        </>
      }
      hint={hint ?? t('outputStaysInSession')}
      className={className}
    >
      {(control) => (
        <div className="inp relative">
          <span className="inline-flex min-w-0 items-center gap-[7px]">
            {value.channel ? (
              <>
                <span className="imark h-[14px] w-[14px]">
                  <PlatformMark platform={value.platform} />
                </span>
                <span className="mono text-[12.5px]">
                  {selectedOpt
                    ? `${chatRoomSigil(selectedOpt.platform)}${selectedOpt.channelName}`
                    : t('currentTarget', { channel: value.channel })}
                </span>
              </>
            ) : (
              <span className="font-sans text-[12.5px] font-normal leading-normal text-(--text-disabled)">
                {t('noneSessionOnly')}
              </span>
            )}
          </span>
          <Icon name="chevron-down" size={15} color="var(--text-tertiary)" />
          <select
            {...control}
            value={selectValue}
            onChange={(e) => pick(e.target.value)}
            className="absolute inset-0 cursor-pointer opacity-0"
            aria-label={t('targetIntegration')}
          >
            <option value="">{t('noneSessionOnly')}</option>
            {selectValue === 'current' && (
              <option value="current">{t('currentTarget', { channel: value.channel ?? '' })}</option>
            )}
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      )}
    </Field>
  )
}
