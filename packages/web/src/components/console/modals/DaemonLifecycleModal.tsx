// No 'use client' here: rendered only by ModalProvider (the client boundary).

import { useEffect, useState } from 'react'
import { Field } from '@/components/ui/Field'
import { useTranslations } from 'next-intl'
import { useConsoleData } from '@/lib/data-context'
import { getDaemonLifecycleOp, type DaemonLifecycleOpDto } from '@/lib/api'
import { daemonLifecycleLabel } from '../DaemonLifecycleBadge'
import type { DaemonRow } from '@/lib/data'
import { registerCommandedLifecycleOpId } from '@/lib/daemon-notifications'
import { isUpgradeAvailable } from '@/lib/version'
import { Button, Icon, Toggle } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { DialogHeader } from '@/components/ui/Dialog'

// Command a live daemon to restart (drain + relaunch, same version) or upgrade (install
// a target version via its CLI, then relaunch onto it). The command only means the daemon
// ACCEPTED it; the real outcome is closed out-of-band when the daemon relaunches and
// re-registers READY. We capture the opened op's `id` from the POST, then poll the fleet
// for THAT op's terminal `status` — never inferring success from a disappearing pending
// op (which is ambiguous: a timeout also clears it, and a fast restart can complete before
// the first poll). cli-daemon-split.md §7.
export default function DaemonLifecycleModal({
  daemon,
  mode,
  onClose
}: {
  daemon: DaemonRow
  mode: 'upgrade' | 'restart'
  onClose: () => void
}) {
  const { upgradeDaemon, restartDaemon, setDaemonAutoUpgrade, daemons, refresh } = useConsoleData()
  const t = useTranslations('Daemons.lifecycleDialog')
  const tAuto = useTranslations('Daemons.detail.autoUpgrade')

  // Upgrade targets: published versions other than the one already running.
  const options = mode === 'upgrade' ? daemon.availableVersions.filter((v) => v !== daemon.version) : []
  const [version, setVersion] = useState(() =>
    daemon.latestVersion && options.includes(daemon.latestVersion) ? daemon.latestVersion : (options[0] ?? '')
  )
  const [autoChoice, setAutoChoice] = useState(daemon.autoUpgrade)
  const [busy, setBusy] = useState(false)
  // The op WE commanded, tracked by id via a dedicated poll — NOT the fleet read model's
  // single latest-op slot (a newer op from another client would strand our tracking).
  const [tracked, setTracked] = useState<DaemonLifecycleOpDto | null>(null)
  // The op row vanished mid-poll (404 → null): e.g. another owner deleted the offline
  // daemon during restart, cascading the row. A TERMINAL state — stop polling, don't spin.
  const [gone, setGone] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const opId = tracked?.id ?? null
  const terminal = gone || tracked?.status === 'succeeded' || tracked?.status === 'failed'
  const live = daemons.find((d) => d.daemonId === daemon.daemonId)

  // Poll our op by id while it is in flight (accepted, not yet terminal). Also refresh the
  // fleet so the detail-view badge tracks alongside; a transient fetch error just retries,
  // but a definitive 404 (null) is terminal (the op no longer exists).
  useEffect(() => {
    if (!opId || terminal) return
    let cancelled = false
    const poll = async () => {
      try {
        const op = await getDaemonLifecycleOp(daemon.daemonId, opId)
        if (cancelled) return
        if (op) setTracked(op)
        else setGone(true) // 404 — the op (or its daemon) is gone; stop polling
        refresh()
      } catch {
        /* transient network/5xx — retry on the next tick */
      }
    }
    const timer = setInterval(poll, 3000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [opId, terminal, daemon.daemonId, refresh])

  // A target below the announced release turns the switch off on the CP, so it shows off and locked.
  const downgrade = mode === 'upgrade' && isUpgradeAvailable(version, daemon.latestVersion)
  const autoLocked = !daemon.autoUpgradeSupported || !daemon.canManageLifecycle || downgrade
  const autoChecked = !autoLocked && autoChoice

  const submit = async () => {
    if (busy || opId) return
    if (mode === 'upgrade' && !version) return
    setBusy(true)
    setErr(null)
    try {
      const op =
        mode === 'upgrade' ? await upgradeDaemon(daemon.daemonId, version) : await restartDaemon(daemon.daemonId)
      registerCommandedLifecycleOpId(op.id)
      setTracked(op) // may already be terminal (fast restart settled during the ACK)
      refresh()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
      return
    }
    // After the op opens, so the daemon's own auto-upgrader stays idle until this upgrade settles.
    try {
      if (mode === 'upgrade' && !autoLocked && autoChecked !== daemon.autoUpgrade)
        await setDaemonAutoUpgrade(daemon.daemonId, autoChecked)
    } catch (e) {
      setErr(t('autoUpgradeNotSaved', { error: e instanceof Error ? e.message : String(e) }))
    } finally {
      setBusy(false)
    }
  }

  const isUpgrade = mode === 'upgrade'
  const title = isUpgrade ? t('upgradeTitle') : t('restartTitle')
  const icon = isUpgrade ? 'circle-arrow-up' : 'refresh-cw'
  const noTargets = isUpgrade && options.length === 0
  // The CP turns auto-upgrade off with a downgrade below the announced release, so say so first.
  const disablesAutoUpgrade = downgrade && daemon.autoUpgrade
  const succeeded = !gone && tracked?.status === 'succeeded'
  const failed = gone || tracked?.status === 'failed'

  return (
    <>
      <DialogHeader
        leading={
          <span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] border border-(--border-subtle) bg-(--surface-sunken)">
            <Icon name={icon} size={16} color="var(--brand)" />
          </span>
        }
        onClose={onClose}
      >
        {title}
      </DialogHeader>
      <div className="modalbody">
        {!opId ? (
          <>
            <div className="mb-[14px] flex items-start gap-[9px] rounded-md border border-(--amber-500) bg-(--status-paused-soft) px-3 py-[11px]">
              <Icon
                name="triangle-exclamation-point"
                size={15}
                color="var(--amber-500)"
                className="mt-[1px] flex-none"
              />
              <span className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)">
                {isUpgrade ? (
                  <>
                    {t.rich('upgradeWarning', {
                      daemon: () => <span className="mono text-(--text-primary)">{daemon.name}</span>
                    })}
                  </>
                ) : (
                  <>
                    {t.rich('restartWarning', {
                      daemon: () => <span className="mono text-(--text-primary)">{daemon.name}</span>
                    })}
                  </>
                )}
              </span>
            </div>
            {isUpgrade &&
              (noTargets ? (
                <div className="font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary)">
                  {t.rich('noTargets', {
                    version: () => <span className="mono text-(--text-secondary)">{daemon.version}</span>
                  })}
                </div>
              ) : (
                <Field
                  label={t('targetVersion')}
                  hint={
                    disablesAutoUpgrade && (
                      <span className="inline-flex items-start gap-[6px]">
                        <Icon name="info" size={13} className="mt-[1px] flex-none" />
                        {t('downgradeDisablesAutoUpgrade')}
                      </span>
                    )
                  }
                >
                  {(control) => (
                    <div className="inp relative">
                      <span className="mono truncate text-[12.5px] text-(--text-primary)">{version}</span>
                      <Icon name="chevron-down" size={15} color="var(--text-tertiary)" className="ml-auto" />
                      <select
                        {...control}
                        value={version}
                        onChange={(e) => setVersion(e.target.value)}
                        className="absolute inset-0 cursor-pointer opacity-0"
                        aria-label={t('targetVersion')}
                      >
                        {options.map((v) => (
                          <option key={v} value={v}>
                            {v}
                            {v === daemon.latestVersion ? ` (latest ${daemon.releaseChannel})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </Field>
              ))}
          </>
        ) : (
          <div className="flex items-center gap-[11px] rounded-[9px] border border-dashed border-(--border-strong) px-[14px] py-[13px]">
            {succeeded ? (
              <>
                <span className="flex h-[22px] w-[22px] flex-none items-center justify-center rounded-full bg-(--status-online)">
                  <Icon name="check" size={13} color="#fff" />
                </span>
                <div className="flex-1">
                  <div className="font-sans text-[13px] font-semibold leading-normal">
                    {isUpgrade ? t('upgraded') : t('restarted')}
                  </div>
                  <div className="mono text-[11px] text-(--text-tertiary)">
                    {isUpgrade
                      ? t('backOnlineVersion', { daemon: daemon.name, version: live?.version ?? version })
                      : t('backOnline', { daemon: daemon.name })}
                  </div>
                </div>
              </>
            ) : failed ? (
              <>
                <span className="flex h-[22px] w-[22px] flex-none items-center justify-center rounded-full bg-(--status-error-soft)">
                  <Icon name="triangle-exclamation-point" size={13} color="var(--status-error)" />
                </span>
                <div className="flex-1">
                  <div className="font-sans text-[13px] font-semibold leading-normal">
                    {gone ? 'Operation no longer available' : isUpgrade ? 'Upgrade failed' : 'Restart failed'}
                  </div>
                  <div className="mono text-[11px] text-(--text-tertiary)">
                    {gone
                      ? `The operation for ${daemon.name} is gone — the daemon may have been removed.`
                      : (tracked?.outcome ?? `${daemon.name} did not come back as expected.`)}
                  </div>
                </div>
              </>
            ) : (
              <>
                <span className="flex-none leading-[0]">
                  <Spinner size={22} />
                </span>
                <div className="flex-1">
                  <div className="font-sans text-[13px] font-semibold leading-normal">
                    {tracked ? daemonLifecycleLabel(tracked) : isUpgrade ? 'Upgrading…' : 'Restarting…'}
                  </div>
                  <div className="mono text-[11px] text-(--text-tertiary)">
                    {tracked?.phase === 'preparing'
                      ? live?.status === 'online'
                        ? 'Agents continue working while the new version is prepared.'
                        : 'Preparing the new version. Agents will be available when the daemon is back online.'
                      : 'Agents will be available when the restart completes.'}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
        {err && (
          <div className="mt-[10px] font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">{err}</div>
        )}
      </div>
      <div className="modalfoot">
        {isUpgrade && !opId && !noTargets ? (
          <span
            className={`flex flex-1 items-center gap-2 font-sans text-[12.5px] font-medium leading-normal ${autoLocked ? 'text-(--text-tertiary)' : 'text-(--text-secondary)'}`}
          >
            <span className={autoLocked ? 'inline-flex opacity-55' : 'inline-flex'}>
              <Toggle
                size="sm"
                checked={autoChecked}
                disabled={autoLocked || busy}
                onChange={setAutoChoice}
                ariaLabel={tAuto('label')}
              />
            </span>
            {tAuto('label')}
          </span>
        ) : (
          <div className="flex-1" />
        )}
        {opId ? (
          <Button variant={terminal ? 'primary' : 'ghost'} onClick={onClose}>
            {terminal ? t('done') : t('close')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={submit}
              className={busy || noTargets || (isUpgrade && !version) ? 'pointer-events-none opacity-50' : undefined}
            >
              <Icon name={icon} size={15} />
              {busy ? t('sending') : isUpgrade ? t('upgrade') : t('restart')}
            </Button>
          </>
        )}
      </div>
    </>
  )
}
