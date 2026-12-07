// No 'use client' here: rendered only inside ModalProvider's tree (the client boundary).

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { QRCodeSVG } from 'qrcode.react'
import { Button, Icon } from '@/components/ui'
import { ApiError } from '@/lib/api'
import { weComScanApi, type WeComScanStartDto } from './api'

// How often the open pane asks the Control Plane whether the code was scanned.
export const WECOM_SCAN_POLL_MS = 3000

// Claims continue this long past the shown expiry, so a scan confirmed at the last moment is not lost.
export const WECOM_SCAN_GRACE_MS = 30_000

export type WeComScanPhase = 'idle' | 'active' | 'expired' | 'completed' | 'failed'

export interface WeComScan {
  phase: WeComScanPhase
  code: WeComScanStartDto | null
  starting: boolean
  remainingMs: number | null
  // Why the scan stopped: a refusal's text, or the BotID of a bot WeCom created that could not be connected.
  error: string | null
  unconnectedBotId: string | null
  // The Control Plane could not tell whether the bot was connected.
  outcomeUnknown: boolean
  // Starting a code failed: WeCom unreachable or its service changed.
  startFailed: boolean
  start(): Promise<void>
}

/** Runs one scan: start a code when enabled, claim it every few seconds until it completes or expires. */
export function useWeComScan(input: {
  agentId: string
  enabled: boolean
  name(): string
  onCompleted(botId: string): void
}): WeComScan {
  const { agentId, enabled } = input
  const [code, setCode] = useState<WeComScanStartDto | null>(null)
  const [starting, setStarting] = useState(false)
  const [completed, setCompleted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [unconnectedBotId, setUnconnectedBotId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [tick, setTick] = useState(0)
  const [startFailed, setStartFailed] = useState(false)
  const [outcomeUnknown, setOutcomeUnknown] = useState(false)
  const busy = useRef(false)
  const latest = useRef(input)
  latest.current = input
  const remainingMs = code && !completed ? Math.max(0, Date.parse(code.expiresAt) - now) : null
  const expired = remainingMs === 0
  const stopped = completed || error !== null || unconnectedBotId !== null
  const claimOpen = !!code && now < Date.parse(code.expiresAt) + WECOM_SCAN_GRACE_MS

  async function start(): Promise<void> {
    if (busy.current) return
    busy.current = true
    setStarting(true)
    setError(null)
    setUnconnectedBotId(null)
    setStartFailed(false)
    try {
      const next = await weComScanApi.start({ agentId })
      setNow(Date.now())
      setCode(next)
    } catch (failure) {
      setStartFailed(true)
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      busy.current = false
      setStarting(false)
    }
  }
  const startRef = useRef(start)
  startRef.current = start

  // The first code is asked for when the pane first opens.
  useEffect(() => {
    if (enabled && !code && error === null) void startRef.current()
  }, [enabled, code, error])

  // The clock ticks while the code may still be claimed, which runs past the shown expiry.
  useEffect(() => {
    if (!code || stopped || !claimOpen) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [code, stopped, claimOpen])

  useEffect(() => {
    if (!enabled || !code || stopped || !claimOpen) return
    let cancelled = false
    const timer = setTimeout(() => {
      weComScanApi.claim({ agentId, scode: code.scode, name: latest.current.name() }).then(
        (answer) => {
          if (cancelled) return
          if (answer.status === 'completed') {
            setCompleted(true)
            latest.current.onCompleted(answer.botId)
          } else setTick((n) => n + 1)
        },
        (failure: unknown) => {
          if (cancelled) return
          const installCode = failure instanceof ApiError ? failure.code : undefined
          if (installCode === 'WECOM_SCAN_INSTALL_FAILED' || installCode === 'WECOM_SCAN_INSTALL_UNKNOWN') {
            const botId = (failure as ApiError).details?.botId
            setOutcomeUnknown(installCode === 'WECOM_SCAN_INSTALL_UNKNOWN')
            setUnconnectedBotId(typeof botId === 'string' ? botId : '')
          } else if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
            setError(failure.message)
          } else setTick((n) => n + 1)
        }
      )
    }, WECOM_SCAN_POLL_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [enabled, code, stopped, claimOpen, tick, agentId])

  const phase: WeComScanPhase = completed
    ? 'completed'
    : error !== null || unconnectedBotId !== null
      ? 'failed'
      : expired
        ? 'expired'
        : code
          ? 'active'
          : 'idle'
  return { phase, code, starting, remainingMs, error, unconnectedBotId, outcomeUnknown, startFailed, start }
}

/** The scan's live state: the QR code, its expiry with a refresh, the rename hint once connected, or the failure. */
export function WeComScanView({
  scan,
  name,
  onPasteInstead
}: {
  scan: WeComScan
  name: string
  onPasteInstead(): void
}) {
  const t = useTranslations('Platforms.wecom.scan')
  const { code, phase } = scan

  if (phase === 'completed') {
    return (
      <div role="status" className="flex flex-col gap-1">
        <Line icon="circle-check" color="var(--status-online)">
          {t('completed.title', { name })}
        </Line>
        <p className="m-0 pl-[22px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
          {t('completed.rename', { name })}
        </p>
      </div>
    )
  }
  if (phase === 'failed') {
    return (
      <div role="alert" className="flex flex-col items-start gap-2">
        <Line icon="circle-exclamation-point" color="var(--status-error)">
          {scan.unconnectedBotId === null
            ? scan.error
            : t(scan.outcomeUnknown ? 'installUnknown' : 'installFailed', { botId: scan.unconnectedBotId })}
        </Line>
        {scan.unconnectedBotId !== null ? (
          <Button size="sm" variant="secondary" onClick={onPasteInstead}>
            {t('pasteInstead')}
          </Button>
        ) : (
          <Button size="sm" variant="secondary" disabled={scan.starting} onClick={() => void scan.start()}>
            {scan.starting ? t('starting') : t('retry')}
          </Button>
        )}
      </div>
    )
  }
  if (phase === 'expired') {
    return (
      <div className="flex flex-col items-center gap-3 desktop:flex-row desktop:items-start">
        <div className="relative flex h-[184px] w-[184px] flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-white p-2">
          {code && <QRCodeSVG value={code.qrUrl} size={166} aria-hidden className="opacity-15 blur-[2px]" />}
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
            <span className="font-sans text-[12.5px] font-semibold leading-normal text-(--text-secondary)">
              {t('expired')}
            </span>
            <Button size="sm" disabled={scan.starting} onClick={() => void scan.start()}>
              <Icon name="refresh-cw" size={13} />
              {scan.starting ? t('starting') : t('refresh')}
            </Button>
          </div>
        </div>
        <div className="font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">{t('expiredHint')}</div>
      </div>
    )
  }
  return (
    <div className="flex flex-col items-center gap-3 desktop:flex-row desktop:items-start">
      <div className="flex h-[184px] w-[184px] flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-white p-2">
        {code ? (
          <QRCodeSVG value={code.qrUrl} size={166} role="img" aria-label={t('alt')} />
        ) : (
          <Icon name="loader" size={18} color="var(--text-tertiary)" className="animate-spin" />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="font-sans text-[12.5px] font-medium leading-normal text-(--text-secondary)">{t('scan')}</div>
        {scan.remainingMs !== null && (
          <div role="timer" className="font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
            {t('expiresIn', { time: clock(scan.remainingMs) })}
          </div>
        )}
      </div>
    </div>
  )
}

function Line({ icon, color, children }: { icon: string; color: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 font-sans text-[12.5px] font-medium leading-[1.5] text-(--text-secondary)">
      <Icon name={icon} size={14} color={color} className="mt-[2px] flex-none" />
      <span>{children}</span>
    </div>
  )
}

// m:ss, rounded up so the code reads 0:00 only once it has expired.
function clock(ms: number): string {
  const seconds = Math.ceil(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
