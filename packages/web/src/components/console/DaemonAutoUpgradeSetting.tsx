'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import type { DaemonRow } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useAgo } from '@/lib/computers'
import { autoUpgradeNotes, type AutoUpgradeNote } from '@/lib/daemon-auto-upgrade'
import { vTag } from '@/components/console/DaemonLifecycleBadge'
import { Icon, Toggle } from '@/components/ui'
import { AnchoredFlyout } from '@/components/ui/AnchoredFlyout'

const NOTE_ICON: Record<AutoUpgradeNote['kind'], string> = {
  upgrading: 'circle-fading-arrow-up',
  upgraded: 'circle-check',
  failed: 'triangle-exclamation-point',
  waiting: 'clock',
  unavailable: 'triangle-exclamation-point'
}
const NOTE_COLOR: Record<AutoUpgradeNote['kind'], string> = {
  upgrading: 'var(--brand)',
  upgraded: 'var(--text-tertiary)',
  failed: 'var(--status-error)',
  waiting: 'var(--text-tertiary)',
  unavailable: 'var(--amber-500)'
}
const NOTE_TEXT: Record<AutoUpgradeNote['kind'], string> = {
  upgrading: 'text-(--brand)',
  upgraded: 'text-(--text-secondary)',
  failed: 'text-(--status-error)',
  waiting: 'text-(--text-tertiary)',
  unavailable: 'text-(--amber-500)'
}

// The header's Auto-upgrade switch beside the version, applied on change; its label opens the help and status notes.
export function DaemonAutoUpgradeSetting({ daemon }: { daemon: DaemonRow }) {
  const t = useTranslations('Daemons.detail.autoUpgrade')
  const { setDaemonAutoUpgrade } = useConsoleData()
  const ago = useAgo()
  const [optimistic, setOptimistic] = useState<boolean | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const busy = optimistic !== null
  const checked = optimistic ?? daemon.autoUpgrade
  const supported = daemon.autoUpgradeSupported
  const locked = !supported || !daemon.canManageLifecycle

  const change = async (next: boolean) => {
    if (busy || locked) return
    setOptimistic(next)
    setErr(null)
    try {
      await setDaemonAutoUpgrade(daemon.daemonId, next)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setOptimistic(null)
    }
  }

  const named = (version: string | null) => (version ? vTag(version) : t('newRelease'))
  const noteText = (note: AutoUpgradeNote): string => {
    switch (note.kind) {
      case 'upgrading':
        return t('upgrading', { version: named(note.version) })
      case 'upgraded':
        return note.settledAt
          ? t('upgradedAgo', { version: named(note.version), ago: ago(note.settledAt) })
          : t('upgraded', { version: named(note.version) })
      case 'failed':
        return note.outcome
          ? t('failed', { version: named(note.version), outcome: note.outcome })
          : t('failedNoReason', { version: named(note.version) })
      case 'waiting':
        return t('waiting', { version: vTag(note.version) })
      case 'unavailable':
        return note.reason === 'cliNotFound'
          ? `${t('blocked.cliNotFound')} ${t('blockedCliHint')}`
          : t(`blocked.${note.reason}`)
    }
  }
  const notes = autoUpgradeNotes(daemon)
  const help = supported ? t('help') : t('unsupported')

  return (
    <span className="inline-flex items-center gap-[6px] whitespace-nowrap">
      <span className={locked ? 'inline-flex opacity-55' : 'inline-flex'}>
        <Toggle
          size="sm"
          checked={checked}
          disabled={locked || busy}
          onChange={(next) => void change(next)}
          ariaLabel={t('label')}
        />
      </span>
      {/* A tap target, not only a hover title: touch screens must reach the reason and the last outcome too. */}
      <AnchoredFlyout
        role="group"
        ariaLabel={t('label')}
        width={280}
        align="start"
        gap={6}
        viewportMargin={16}
        className="p-3!"
        triggerClassName="inline-flex"
        trigger={({ open, toggle }) => (
          <button
            type="button"
            aria-expanded={open}
            onClick={toggle}
            title={[help, ...notes.map(noteText)].join('\n')}
            className="inline-flex cursor-pointer items-center gap-[6px] border-0 bg-transparent p-0 font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)"
          >
            {t('label')}
            {notes.map((note) => (
              <Icon key={note.kind} name={NOTE_ICON[note.kind]} size={13} color={NOTE_COLOR[note.kind]} />
            ))}
          </button>
        )}
      >
        {() => (
          <div role="note" className="flex flex-col gap-[6px] whitespace-normal">
            <span className="font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">{help}</span>
            {notes.map((note) => (
              <span
                key={note.kind}
                className={`flex items-start gap-[6px] font-sans text-[12px] font-medium leading-[1.5] ${NOTE_TEXT[note.kind]}`}
              >
                <Icon name={NOTE_ICON[note.kind]} size={13} className="mt-[2px] flex-none" />
                <span className="min-w-0 break-words">{noteText(note)}</span>
              </span>
            ))}
          </div>
        )}
      </AnchoredFlyout>
      {err && <span className="font-sans text-[12px] font-normal leading-normal text-(--status-error)">{err}</span>}
    </span>
  )
}
