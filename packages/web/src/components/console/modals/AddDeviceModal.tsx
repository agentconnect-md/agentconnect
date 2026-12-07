// No 'use client' here: rendered only by ModalProvider (the client boundary).

// Add device (mobile-devices-qr-login.md §3.3, §8.1): a QR sign-in code kept alive by polling, approved here before the phone gets tokens.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { QRCodeSVG } from 'qrcode.react'
import { useSWRConfig } from 'swr'
import {
  ApiError,
  ORG_SSO_SIGN_IN_REQUIRED,
  approveDeviceLink,
  cancelDeviceLink,
  createDeviceLink,
  denyDeviceLink,
  fetchDeviceLink,
  signOutMyDeviceFromOrg,
  type DeviceLinkDto,
  type DeviceLinkStatus,
  type DeviceLinkViewDto
} from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { profileKeys } from '@/lib/swr-keys'
import { isMobileViewport } from '@/lib/use-is-mobile'
import { Button, Icon } from '@/components/ui'
import { DEVICE_PLATFORM_NAMES, orgDisplayName } from '@/components/console/ConnectedRow'
import { signInThroughOrgSso } from '@/components/console/OrgGate'

/** The poll that is also the link's heartbeat: the CP drops a link not polled for ten seconds. */
export const DEVICE_LINK_POLL_MS = 2000
/** Expired codes replaced in place before the dialog waits for **Show new code** (ten minutes in all). */
export const MAX_CODE_REPLACEMENTS = 5

const SETTLED: ReadonlySet<DeviceLinkStatus> = new Set(['redeemed', 'denied', 'cancelled', 'expired'])

type Failure = 'cancelled' | 'denied' | 'expired' | 'mismatch' | 'rateLimited' | 'sso' | { message: string }
type Link = DeviceLinkDto & { orgId: string }
type Busy = 'approve' | 'deny' | 'revoke' | 'sso'

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

function failureOf(cause: unknown): Failure {
  if (cause instanceof ApiError && cause.status === 429) return 'rateLimited'
  if (cause instanceof ApiError && cause.status === 403 && cause.code === ORG_SSO_SIGN_IN_REQUIRED) return 'sso'
  return { message: messageOf(cause) }
}

/** The API host the phone will talk to, read from the link's fragment (`s`). */
export function linkServerHost(url: string): string | null {
  try {
    const server = new URLSearchParams(new URL(url).hash.slice(1)).get('s')
    return server ? (server.split('/')[0] ?? null) : null
  } catch {
    return null
  }
}

function clock(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export default function AddDeviceModal({
  onClose,
  onDeviceAdded
}: {
  onClose: () => void
  onDeviceAdded?: (deviceId: string) => void
}) {
  const t = useTranslations('Profile.devices')
  // Fixed when the dialog opens: a same-device link is never drawn as a QR code, and a rotation must not replace it.
  const [sameDevice] = useState(isMobileViewport)
  const { orgs, activeOrg } = useOrgs()
  const { mutate } = useSWRConfig()
  const [orgId, setOrgId] = useState(() => activeOrg?.id ?? orgs[0]?.id ?? '')
  // Bumped to mint a fresh code; the effect that minted the previous one cancels it.
  const [round, setRound] = useState(0)
  const [link, setLink] = useState<Link | null>(null)
  const [view, setView] = useState<DeviceLinkViewDto | null>(null)
  const [replaced, setReplaced] = useState(0)
  const [paused, setPaused] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [busy, setBusy] = useState<Busy | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  // The `link:status` last reacted to, so a repeated poll answer acts once.
  const handled = useRef<string | null>(null)

  // One code per round; closing the dialog or replacing the code sends DELETE for it.
  useEffect(() => {
    if (!orgId) return
    let live = true
    let minted: string | null = null
    // On a phone-width console the link opens the app on this phone, which pauses this tab and its heartbeat.
    createDeviceLink(orgId, ['mcp:read', 'mcp:write'], sameDevice).then(
      (next) => {
        minted = next.id
        if (!live) {
          void cancelDeviceLink(next.id).catch(() => undefined)
          return
        }
        setLink({ ...next, orgId })
        setNow(Date.now())
      },
      (cause: unknown) => {
        if (live) setFailure(failureOf(cause))
      }
    )
    return () => {
      live = false
      if (minted) void cancelDeviceLink(minted).catch(() => undefined)
    }
  }, [orgId, round, sameDevice])

  const settled = view !== null && SETTLED.has(view.status)
  useEffect(() => {
    if (!link || paused || settled) return
    let live = true
    const tick = async () => {
      try {
        const next = await fetchDeviceLink(link.id)
        // A poll sent before the approval must not bring the approval prompt back.
        if (live) setView((prev) => (prev?.status === 'approved' && next.status === 'claimed' ? prev : next))
      } catch (cause) {
        // A reaped link reads 404, which the dialog treats like an expired one; anything else retries on the next tick.
        if (live && cause instanceof ApiError && cause.status === 404)
          setView((prev) => ({
            orgName: null,
            ...prev,
            orgId: link.orgId,
            status: 'expired',
            expiresAt: link.expiresAt
          }))
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), DEVICE_LINK_POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [link, paused, settled])

  const waiting = link !== null && !paused && failure === null && (view === null || view.status === 'waiting')
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [waiting])

  const remint = () => {
    setLink(null)
    setView(null)
    setFailure(null)
    setActionError(null)
    setRound((r) => r + 1)
  }

  // Replacement follows the CP's word that the code expired, so a skewed local clock cannot burn through codes.
  useEffect(() => {
    if (!link || !view) return
    const key = `${link.id}:${view.status}`
    if (handled.current === key) return
    handled.current = key
    if (view.status === 'expired' && !view.device) {
      if (replaced < MAX_CODE_REPLACEMENTS) {
        setReplaced((n) => n + 1)
        remint()
      } else setPaused(true)
    } else if (view.status === 'expired') setFailure('expired')
    else if (view.status === 'cancelled') setFailure('cancelled')
    else if (view.status === 'denied') setFailure('denied')
    else if (view.status === 'redeemed') {
      void mutate(profileKeys.devices)
      if (view.deviceId) onDeviceAdded?.(view.deviceId)
    }
  }, [link, view, replaced, mutate, onDeviceAdded])

  const restart = () => {
    setReplaced(0)
    setPaused(false)
    remint()
  }
  const changeOrg = (next: string) => {
    if (next === orgId) return
    setReplaced(0)
    setPaused(false)
    setLink(null)
    setView(null)
    setFailure(null)
    setOrgId(next)
  }

  // A link claimed before number matching shipped offers no choices; the CP then takes any number.
  const approve = async (number = 10) => {
    if (!link || busy) return
    setBusy('approve')
    setActionError(null)
    try {
      await approveDeviceLink(link.id, number)
      setView((prev) => (prev?.status === 'claimed' ? { ...prev, status: 'approved' } : prev))
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 422) {
        // The CP refused the phone; its next poll reads `denied`, which must not replace this message.
        handled.current = `${link.id}:denied`
        setFailure('mismatch')
      }
      // 409: the request lapsed or was closed elsewhere; the next poll shows which.
      else
        setActionError(
          cause instanceof ApiError && cause.status === 409 ? t('add.errors.notWaiting') : messageOf(cause)
        )
    } finally {
      setBusy(null)
    }
  }

  const deny = async () => {
    if (!link || busy) return
    setBusy('deny')
    handled.current = `${link.id}:denied`
    try {
      await denyDeviceLink(link.id)
    } catch {
      // Closing cancels the link anyway.
    }
    onClose()
  }

  const revoke = async () => {
    if (!view?.deviceId || busy) return
    setBusy('revoke')
    setActionError(null)
    try {
      await signOutMyDeviceFromOrg(view.deviceId, view.orgId)
      void mutate(profileKeys.devices)
      onClose()
    } catch (cause) {
      setActionError(messageOf(cause))
      setBusy(null)
    }
  }

  const ssoConnector = orgs.find((o) => o.id === orgId)?.ssoSignIn?.connectorId
  const signInWithSso = async () => {
    if (!ssoConnector || busy) return
    setBusy('sso')
    try {
      await signInThroughOrgSso(ssoConnector)
    } catch (cause) {
      setActionError(messageOf(cause))
      setBusy(null)
    }
  }

  const orgName = orgDisplayName(orgId, view?.orgName ?? null, orgs)
  const device = view?.device
  const deviceDetails = device
    ? [
        DEVICE_PLATFORM_NAMES[device.platform],
        device.appVersion ? t('appVersion', { version: device.appVersion }) : null
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  const choices = view?.matchChoices ?? []
  const status = view?.status
  const stage = failure
    ? 'failed'
    : status === 'redeemed'
      ? 'done'
      : status === 'approved'
        ? 'signingIn'
        : status === 'claimed'
          ? 'approve'
          : 'code'
  const remaining = link ? Date.parse(view?.expiresAt ?? link.expiresAt) - now : null
  const host = link ? linkServerHost(link.url) : null
  const bold = (chunks: ReactNode) => <strong className="font-semibold text-(--text-primary)">{chunks}</strong>

  const settings = (
    <div className="fld mb-4 min-w-0">
      <span className="fldlbl">{t('add.organization')}</span>
      <div className="inp relative">
        <span className="truncate text-(--text-primary)">{orgDisplayName(orgId, null, orgs)}</span>
        <Icon name="chevron-down" size={15} color="var(--text-tertiary)" className="ml-auto" />
        <select
          value={orgId}
          onChange={(e) => changeOrg(e.target.value)}
          className="absolute inset-0 cursor-pointer opacity-0"
          aria-label={t('add.organization')}
        >
          {orgs.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name ?? o.slug}
            </option>
          ))}
        </select>
      </div>
    </div>
  )

  const expiry = paused ? (
    <div className="font-sans text-[12.5px] font-semibold leading-normal text-(--text-secondary)">
      {t('add.expired')}
    </div>
  ) : remaining !== null ? (
    <div role="timer" className="font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)">
      {t('add.expiresIn', { time: clock(remaining) })}
    </div>
  ) : null

  const showNew = (
    <Button size="sm" onClick={restart}>
      <Icon name="refresh-cw" size={13} />
      {t('add.showNewCode')}
    </Button>
  )

  const code = sameDevice ? (
    <div className="flex flex-col gap-3">
      {link && !paused ? (
        // A new tab keeps this dialog polling and approving when no app link catches the URL; `ph-no-capture` keeps the code out of click analytics.
        <a
          href={link.url}
          target="_blank"
          rel="noreferrer"
          className="ph-no-capture dsbtn dsbtn-primary self-start no-underline"
        >
          <Icon name="smartphone" size={15} />
          {t('add.openInApp')}
        </a>
      ) : paused ? (
        <div className="self-start">{showNew}</div>
      ) : (
        <Icon name="loader" size={18} color="var(--text-tertiary)" className="animate-spin" />
      )}
      {expiry}
      <p className="m-0 font-sans text-[12.5px] font-normal leading-[1.55] text-(--text-secondary)">
        {t('add.openInAppHint')}
      </p>
      <p className="m-0 font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">{t('add.noShare')}</p>
    </div>
  ) : (
    <div className="flex items-start gap-5">
      <div className="flex flex-none flex-col items-center gap-2">
        <div className="relative flex h-[238px] w-[238px] items-center justify-center rounded-md border border-(--border-subtle) bg-white p-2">
          {link ? (
            <QRCodeSVG
              value={link.url}
              size={220}
              role="img"
              aria-label={t('add.qrAlt')}
              aria-hidden={paused}
              className={paused ? 'opacity-15 blur-[4px]' : ''}
            />
          ) : (
            <Icon name="loader" size={18} color="var(--text-tertiary)" className="animate-spin" />
          )}
          {paused && <div className="absolute inset-0 flex items-center justify-center">{showNew}</div>}
        </div>
        {host && <span className="mono text-[11.5px] text-(--text-tertiary)">{host}</span>}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {expiry}
        <ol className="m-0 flex list-decimal flex-col gap-2 pl-[18px] font-sans text-[13px] font-normal leading-[1.5] text-(--text-secondary)">
          <li>{t('add.stepOpen')}</li>
          <li>{t.rich('add.stepTap', { b: bold })}</li>
          <li>{t('add.stepPoint')}</li>
        </ol>
        <p className="m-0 flex items-start gap-[6px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
          <Icon name="shield-exclamation-point" size={13} className="mt-[2px] flex-none" />
          {t('add.noShare')}
        </p>
      </div>
    </div>
  )

  const failureText =
    failure === null
      ? null
      : failure === 'sso'
        ? t('add.errors.sso', { org: orgDisplayName(orgId, null, orgs) })
        : typeof failure === 'string'
          ? t(`add.errors.${failure}`)
          : failure.message

  const body =
    stage === 'failed' ? (
      <div role="alert" className="flex items-start gap-2 font-sans text-[13px] font-normal leading-[1.5]">
        <Icon name="circle-exclamation-point" size={15} color="var(--status-error)" className="mt-[2px] flex-none" />
        <span className="text-(--text-primary)">{failureText}</span>
      </div>
    ) : stage === 'approve' && device ? (
      <div className="flex flex-col gap-2">
        <div className="font-sans text-[15px] font-semibold leading-normal text-(--text-primary) [overflow-wrap:anywhere]">
          {t('add.approveTitle', { name: device.name, details: deviceDetails })}
        </div>
        <div className="font-sans text-[13px] font-normal leading-[1.5] text-(--text-secondary)">
          {t('add.approveOrg', { org: orgName })}
        </div>
        <div className="mt-1 flex items-start gap-[6px] rounded-md bg-(--surface-sunken) px-3 py-2 font-sans text-[12.5px] font-medium leading-[1.5] text-(--text-primary)">
          <Icon name="shield-exclamation-point" size={14} color="var(--status-paused)" className="mt-[2px] flex-none" />
          {t('add.approveWarning')}
        </div>
        {choices.length > 0 && (
          <div className="mt-2 flex flex-col gap-2">
            <div className="font-sans text-[13px] font-semibold leading-normal text-(--text-primary)">
              {t('add.matchPrompt')}
            </div>
            <div className="flex gap-2">
              {choices.map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={busy !== null}
                  aria-label={t('add.matchChoice', { number: n })}
                  onClick={() => void approve(n)}
                  className="h-14 flex-1 cursor-pointer rounded-lg border border-(--border-default) bg-(--surface-card) font-mono text-[24px] font-semibold leading-normal text-(--text-primary) hover:border-(--brand) disabled:cursor-default disabled:opacity-60"
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    ) : stage === 'signingIn' ? (
      <div role="status" className="flex items-center gap-2 font-sans text-[13px] font-normal leading-normal">
        <Icon name="loader" size={15} color="var(--text-tertiary)" className="animate-spin" />
        {t('add.signingIn')}
      </div>
    ) : stage === 'done' ? (
      <div role="status" className="flex items-start gap-2 font-sans text-[14px] font-semibold leading-normal">
        <Icon name="circle-check" size={16} color="var(--status-online)" className="mt-[1px] flex-none" />
        <span className="[overflow-wrap:anywhere]">
          {t('add.signedIn', { name: device?.name ?? t('add.thePhone'), org: orgName })}
        </span>
      </div>
    ) : (
      code
    )

  const footer =
    stage === 'approve' ? (
      <>
        <Button variant="ghost" disabled={busy !== null} onClick={() => void deny()}>
          {t('cancel')}
        </Button>
        {choices.length === 0 ? (
          <Button variant="primary" disabled={busy !== null} onClick={() => void approve()}>
            {busy === 'approve' ? t('add.approving') : t('add.signIn')}
          </Button>
        ) : null}
      </>
    ) : stage === 'done' ? (
      <>
        <Button variant="danger" disabled={busy !== null} onClick={() => void revoke()}>
          {busy === 'revoke' ? t('add.revoking') : t('add.revoke')}
        </Button>
        <Button variant="primary" disabled={busy !== null} onClick={onClose}>
          {t('add.done')}
        </Button>
      </>
    ) : stage === 'failed' ? (
      <>
        <Button variant="ghost" disabled={busy !== null} onClick={onClose}>
          {t('add.close')}
        </Button>
        {failure === 'sso' ? (
          ssoConnector ? (
            <Button variant="primary" disabled={busy !== null} onClick={() => void signInWithSso()}>
              {t('add.ssoSignIn')}
            </Button>
          ) : null
        ) : (
          <Button variant="primary" onClick={restart}>
            {t('add.showNewCode')}
          </Button>
        )}
      </>
    ) : (
      <Button variant="ghost" onClick={onClose}>
        {t('add.close')}
      </Button>
    )

  return (
    <>
      <div className="modalhead">
        <span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] bg-(--brand-soft)">
          <Icon name="smartphone" size={16} color="var(--brand)" />
        </span>
        <span className="flex-1 font-sans text-[16px] font-semibold leading-normal">{t('addDevice')}</span>
        <button type="button" className="iconbtn" aria-label={t('add.close')} onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="modalbody">
        {stage === 'code' || stage === 'failed' ? settings : null}
        {body}
        {actionError && (
          <div
            role="alert"
            className="mt-3 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error) [overflow-wrap:anywhere]"
          >
            {actionError}
          </div>
        )}
      </div>
      <div className="modalfoot">
        <div className="flex-1" />
        {footer}
      </div>
    </>
  )
}
