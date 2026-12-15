// No 'use client' here: rendered only by ModalProvider (the client boundary).

// Add Computer (computer-use.md §3.6): mint a one-time registration token on open and wait for the desktop to come online.
import { Tabs, TabList, TabTrigger, TabPanel } from '@/components/ui/Tabs'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  ApiError,
  createComputerRegistration,
  fetchComputer,
  fetchComputerRegistration,
  setComputerSharing,
  type ComputerDto,
  type ComputerRegistrationDto
} from '@/lib/api'
import { computerInstallCommand, type InstallKind, useAgo } from '@/lib/computers'
import { useOrgs } from '@/lib/org-context'
import { useConsoleData } from '@/lib/data-context'
import { Spinner } from '@/components/marks'
import { Button, Icon } from '@/components/ui'
import { VisibilityField, sameSharing, type SharingValue } from '@/components/console/VisibilityField'
import { DialogHeader } from '@/components/ui/Dialog'

/** How often the dialog asks whether the desktop has registered and connected. */
export const REGISTRATION_POLL_MS = 3000

const KINDS: InstallKind[] = ['desktop', 'docker']

export default function AddComputerModal({ onClose }: { onClose: () => void }) {
  const fid = useId()
  const t = useTranslations('Computers.add')
  const ago = useAgo()
  const router = useRouter()
  const { orgPath } = useOrgs()
  const [kind, setKind] = useState<InstallKind>('desktop')
  const [name, setName] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [registration, setRegistration] = useState<ComputerRegistrationDto | null>(null)
  const [computerId, setComputerId] = useState<string | null>(null)
  const [computer, setComputer] = useState<ComputerDto | null>(null)
  const [copied, setCopied] = useState(false)
  const [expired, setExpired] = useState(false)
  const [saving, setSaving] = useState(false)
  const connected = computer !== null && computer.status !== 'offline' && computer.status !== 'revoked'
  // The CP registers someone's desktop seen by its registrant alone; a change here is written once it connects.
  const { members } = useConsoleData()
  const me = members.find((m) => m.isCurrentUser)?.userId
  const registered: SharingValue = { visibility: 'restricted', sharedWith: me ? [me] : [] }
  const [sharing, setSharing] = useState<SharingValue | null>(null)
  const minted = useRef(false)

  const mint = useCallback(async () => {
    setErr(null)
    try {
      setRegistration(await createComputerRegistration({}))
    } catch (cause) {
      setErr(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  // One token per opening; the ref dedupes StrictMode's double effect so only one is minted.
  useEffect(() => {
    if (minted.current) return
    minted.current = true
    void mint()
  }, [mint])

  // Wait for the token to be spent, then for the new Computer's channel to report in.
  useEffect(() => {
    if (!registration || connected || expired) return
    let active = true
    const tick = async () => {
      try {
        if (!computerId) {
          const status = await fetchComputerRegistration(registration.registrationId)
          if (!active) return
          if (status.computerId) setComputerId(status.computerId)
          else if (Date.now() > Date.parse(registration.expiresAt)) setExpired(true)
          return
        }
        const row = await fetchComputer(computerId)
        if (active) setComputer(row)
      } catch (cause) {
        // A reaped registration reads 404; any other failure is retried on the next tick.
        if (active && !computerId && cause instanceof ApiError && cause.status === 404) setExpired(true)
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), REGISTRATION_POLL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [registration, computerId, connected, expired])

  const restart = () => {
    setRegistration(null)
    setExpired(false)
    setCopied(false)
    void mint()
  }

  // Applies a changed visibility to the Computer the token created, then opens it.
  const open = async () => {
    if (saving || !computer) return
    setSaving(true)
    setErr(null)
    try {
      if (sharing && !sameSharing(sharing, registered)) await setComputerSharing(computer.id, sharing)
      onClose()
      router.push(orgPath(`/computers/${computer.id}`))
    } catch (cause) {
      setErr(cause instanceof Error ? cause.message : String(cause))
      setSaving(false)
    }
  }

  const command = registration ? computerInstallCommand(kind, registration, name) : null
  const copy = async () => {
    if (!command) return
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* clipboard unavailable (insecure context); the text stays selectable */
    }
  }

  return (
    <>
      <DialogHeader icon="monitor" tone="neutral" onClose={onClose}>
        {t('title')}
      </DialogHeader>
      <div className="modalbody">
        <p className="mb-[14px] font-sans text-[13px] font-normal leading-[1.55] text-(--text-secondary)">
          {t('description')}
        </p>
        <Tabs
          value={kind}
          onValueChange={(next) => {
            setKind(next as InstallKind)
            setCopied(false)
          }}
          className="overflow-hidden rounded-[9px] border border-(--gray-800) bg-(--gray-1000)"
        >
          <div className="flex items-stretch border-b border-(--gray-800)">
            <TabList className="flex items-stretch" aria-label={t('installMethod')}>
              {KINDS.map((value) => (
                <TabTrigger
                  value={value}
                  key={value}
                  className={`inline-flex cursor-pointer items-center gap-[6px] border-0 border-b-2 bg-transparent px-[13px] py-[9px] font-mono text-[11px] font-medium leading-normal ${
                    kind === value
                      ? 'border-(--magenta-300) text-[#cdd6e0]'
                      : 'border-transparent text-(--text-inverse-dim) hover:text-[#cdd6e0]'
                  }`}
                >
                  <Icon name="terminal" size={13} />
                  {t(`kind.${value}`)}
                </TabTrigger>
              ))}
            </TabList>
            <button
              type="button"
              onClick={() => void copy()}
              disabled={!command}
              className="ml-auto inline-flex cursor-pointer items-center gap-[5px] border-0 bg-transparent px-[13px] py-[9px] font-mono text-[11px] font-medium leading-normal text-(--text-inverse-dim) disabled:cursor-default disabled:opacity-50"
            >
              <Icon name={copied ? 'check' : 'copy'} size={12} />
              {copied ? t('copied') : t('copy')}
            </button>
          </div>
          <TabPanel
            value={kind}
            values={KINDS}
            data-install-command
            className="break-all px-[14px] py-[13px] font-mono text-[12px] leading-[1.7] text-[#cdd6e0]"
          >
            {command ? (
              <>
                <span className="text-(--magenta-300)">$</span> {command}
              </>
            ) : err && !registration ? (
              <span className="text-(--status-error)">{t('mintError', { message: err })}</span>
            ) : (
              <span className="text-(--text-inverse-dim)">{t('minting')}</span>
            )}
          </TabPanel>
        </Tabs>
        <p className="mt-[8px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
          {t(`kindHint.${kind}`)}
          {registration && !expired && ` ${t('expires', { when: ago(registration.expiresAt) })}`}
        </p>
        {registration && (
          <div className="mt-[14px] flex items-center gap-[11px] rounded-[9px] border border-dashed border-(--border-strong) px-[14px] py-[13px]">
            {expired ? (
              <>
                <span className="flex h-[22px] w-[22px] flex-none items-center justify-center leading-[0]">
                  <Icon name="triangle-exclamation-point" size={18} color="var(--status-paused)" />
                </span>
                <div className="flex-1">
                  <div className="font-sans text-[13px] font-semibold leading-normal">{t('expired')}</div>
                  <div className="mono text-[11px] text-(--text-tertiary)">{t('expiredHint')}</div>
                </div>
              </>
            ) : connected ? (
              <>
                <span className="flex h-[22px] w-[22px] flex-none items-center justify-center rounded-full bg-(--status-online)">
                  <Icon name="check" size={13} color="#fff" />
                </span>
                <div className="flex-1">
                  <div className="font-sans text-[13px] font-semibold leading-normal">{t('connected')}</div>
                  <div className="mono text-[11px] text-(--text-tertiary)">{computer?.name}</div>
                </div>
              </>
            ) : (
              <>
                <span className="flex-none leading-[0]">
                  <Spinner size={22} />
                </span>
                <div className="flex-1">
                  <div className="font-sans text-[13px] font-semibold leading-normal">
                    {computerId ? t('registered') : t('waiting')}
                  </div>
                  <div className="mono text-[11px] text-(--text-tertiary)">
                    {computerId ? t('registeredHint') : t('waitingHint')}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
        {/* The name rides in the command, so it only counts until the desktop registers. */}
        <div className="fld mt-[14px]">
          <label className="fldlbl" htmlFor={`${fid}-name`}>
            {t('name')} <span className="font-normal text-(--text-tertiary)">· {t('optional')}</span>
          </label>
          <input
            id={`${fid}-name`}
            className="inp"
            value={name}
            maxLength={120}
            spellCheck={false}
            disabled={computerId !== null}
            placeholder={(computerId && computer?.name) || t('namePlaceholder')}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <VisibilityField value={sharing ?? registered} onChange={setSharing} disabled={saving} />
        <span className="mt-[6px] block font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
          {t('visibilityHint')}
        </span>
        {err && registration && (
          <div
            role="alert"
            className="mt-[14px] flex items-start gap-2 rounded-md border border-(--status-error) bg-(--status-error-soft) px-3 py-[11px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--status-error)"
          >
            <Icon name="triangle-exclamation-point" size={15} />
            {t('saveError', { message: err })}
          </div>
        )}
      </div>
      <div className="modalfoot">
        <span className="mono text-[11px] text-(--text-tertiary)">{registration ? t('shownOnce') : ''}</span>
        <div className="flex-1" />
        {connected && computer ? (
          <Button variant="primary" disabled={saving} onClick={() => void open()}>
            {saving ? t('saving') : t('open')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('cancel')}
            </Button>
            {(expired || (err && !registration)) && (
              <Button variant="primary" onClick={restart}>
                {t('createNew')}
              </Button>
            )}
          </>
        )}
      </div>
    </>
  )
}
