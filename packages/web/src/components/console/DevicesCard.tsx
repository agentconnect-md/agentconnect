'use client'

// The phones and Macs signed in through the AgentConnect app, with rename and per-organization sign-out (mobile-devices-qr-login.md §8.1).
import { useEffect, useState } from 'react'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { MOCK_MODE } from '@/lib/data'
import {
  fetchMyDevices,
  renameMyDevice,
  signOutMyDevice,
  signOutMyDeviceFromOrg,
  fmtDate,
  type DeviceDto,
  type DeviceOrgDto,
  type OrgDto
} from '@/lib/api'
import { profileKeys } from '@/lib/swr-keys'
import { Scrim } from '@/components/console/Scrim'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { useModal } from '@/components/console/ModalProvider'
import {
  DEVICE_PLATFORM_NAMES,
  ConnectedCard,
  ConnectedChip,
  ConnectedNote,
  ConnectedRow,
  ConnectedRowMenu,
  isViewOnly,
  orgDisplayName
} from '@/components/console/ConnectedRow'

/** How long the row a QR sign-in just added stays highlighted. */
export const HIGHLIGHT_MS = 10_000

type SignOut = { device: DeviceDto; org: DeviceOrgDto | null }

export default function DevicesCard({ orgs, mobile = false }: { orgs: OrgDto[]; mobile?: boolean }) {
  const t = useTranslations('Profile.devices')
  const format = useFormatter()
  const [renaming, setRenaming] = useState<DeviceDto | null>(null)
  const [signingOut, setSigningOut] = useState<SignOut | null>(null)
  const [added, setAdded] = useState<string | null>(null)
  const { openModal } = useModal()
  const { data, error, isLoading, mutate } = useSWR<DeviceDto[]>(MOCK_MODE ? null : profileKeys.devices, fetchMyDevices)
  const devices = data ?? []
  const reload = () => {
    void mutate().catch(() => undefined)
  }
  const orgName = (o: DeviceOrgDto) => orgDisplayName(o.orgId, o.orgName, orgs)

  useEffect(() => {
    if (!added) return
    const timer = setTimeout(() => setAdded(null), HIGHLIGHT_MS)
    return () => clearTimeout(timer)
  }, [added])

  // Mock mode has no Control Plane to issue a code.
  const addButton = MOCK_MODE ? null : (
    <Button
      variant="secondary"
      size="xs"
      onClick={() => openModal('addDevice', undefined, { onDeviceAdded: setAdded })}
    >
      <Icon name="plus" size={14} />
      {t('addDevice')}
    </Button>
  )

  const rows = devices.map((d) => {
    const meta = [
      d.osVersion ? `${DEVICE_PLATFORM_NAMES[d.platform]} ${d.osVersion}` : DEVICE_PLATFORM_NAMES[d.platform],
      d.appVersion ? t('appVersion', { version: d.appVersion }) : null,
      d.signInMethod === 'qr' ? t('signInQr') : t('signInBrowser'),
      fmtDate(d.createdAt)
    ]
      .filter(Boolean)
      .join(' · ')
    const chips = d.orgs.map((o) => (
      <ConnectedChip key={o.orgId}>
        {isViewOnly(o.scopes) ? `${orgName(o)} · ${t('viewOnly')}` : orgName(o)}
        {o.push === 'on' ? (
          <span role="img" aria-label={t('pushOn')} title={t('pushOn')} className="inline-flex">
            <Icon name="bell" size={11} />
          </span>
        ) : null}
      </ConnectedChip>
    ))
    return (
      <ConnectedRow
        key={d.id}
        icon={d.platform === 'macos' ? 'laptop' : 'smartphone'}
        title={d.name}
        lastUsed={
          d.lastUsedAt
            ? t('lastUsed', { time: format.relativeTime(new Date(d.lastUsedAt), { now: Date.now(), style: 'narrow' }) })
            : t('neverUsed')
        }
        meta={meta}
        chips={chips}
        highlighted={d.id === added}
        actions={
          <ConnectedRowMenu
            label={t('menu', { name: d.name })}
            items={[
              { key: 'rename', label: t('rename'), icon: 'pencil', onSelect: () => setRenaming(d) },
              ...d.orgs.map((o) => ({
                key: `sign-out-${o.orgId}`,
                label: t('signOutOf', { org: orgName(o) }),
                icon: 'log-out',
                onSelect: () => setSigningOut({ device: d, org: o })
              })),
              {
                key: 'sign-out-everywhere',
                label: t('signOutEverywhere'),
                icon: 'log-out',
                danger: true,
                onSelect: () => setSigningOut({ device: d, org: null })
              }
            ]}
          />
        }
      />
    )
  })

  const body =
    error && data === undefined ? (
      <ConnectedNote error>{t('loadError')}</ConnectedNote>
    ) : isLoading ? (
      <ConnectedNote>{t('loading')}</ConnectedNote>
    ) : devices.length === 0 ? (
      <ConnectedNote>
        <div className="flex flex-col items-start gap-3">
          <span>{t('empty')}</span>
          {addButton}
        </div>
      </ConnectedNote>
    ) : (
      rows
    )

  return (
    <ConnectedCard title={t('title')} mobile={mobile} action={addButton}>
      {body}
      {renaming && <RenameDeviceModal device={renaming} onClose={() => setRenaming(null)} onSaved={reload} />}
      {signingOut && (
        <SignOutDialog
          target={signingOut}
          orgName={signingOut.org ? orgName(signingOut.org) : null}
          onClose={() => setSigningOut(null)}
          onDone={reload}
        />
      )}
    </ConnectedCard>
  )
}

function SignOutDialog({
  target,
  orgName,
  onClose,
  onDone
}: {
  target: SignOut
  orgName: string | null
  onClose: () => void
  onDone: () => void
}) {
  const t = useTranslations('Profile.devices')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const { device, org } = target
  const confirm = async () => {
    setBusy(true)
    setErr(null)
    try {
      if (org) await signOutMyDeviceFromOrg(device.id, org.orgId)
      else await signOutMyDevice(device.id)
      onDone()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }
  return (
    <ConfirmationDialog
      title={orgName ? t('signOutOf', { org: orgName }) : t('signOutEverywhere')}
      confirmLabel={t('signOut')}
      busy={busy}
      busyLabel={t('signingOut')}
      error={err}
      destructive
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      {orgName
        ? t('signOutOrgBody', { name: device.name, org: orgName })
        : t('signOutEverywhereBody', { name: device.name })}
    </ConfirmationDialog>
  )
}

function RenameDeviceModal({
  device,
  onClose,
  onSaved
}: {
  device: DeviceDto
  onClose: () => void
  onSaved: () => void
}) {
  const t = useTranslations('Profile.devices')
  const [name, setName] = useState(device.name)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const trimmed = name.trim()
  const save = async () => {
    if (busy || !trimmed) return
    if (trimmed === device.name) {
      onClose()
      return
    }
    setBusy(true)
    setErr(null)
    try {
      await renameMyDevice(device.id, trimmed)
      onSaved()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }
  return (
    <Scrim onEscape={busy ? undefined : onClose}>
      <div className="modal max-w-[440px]" role="dialog" aria-modal="true" aria-label={t('renameTitle')}>
        <div className="modalhead">
          <span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] bg-(--brand-soft)">
            <Icon name="pencil" size={16} color="var(--brand)" />
          </span>
          <span className="flex-1 font-sans text-[16px] font-semibold leading-normal">{t('renameTitle')}</span>
          <button type="button" className="iconbtn" aria-label={t('cancel')} disabled={busy} onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <div className="modalbody">
            <label className="flex flex-col gap-[6px]">
              <span className="fldlbl">{t('nameLabel')}</span>
              <input
                className="inp placeholder:text-(--text-tertiary)"
                value={name}
                maxLength={64}
                autoFocus
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {err && (
              <div
                className="mt-[10px] font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)"
                role="alert"
              >
                {err}
              </div>
            )}
          </div>
          <div className="modalfoot">
            <div className="flex-1" />
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button type="submit" variant="primary" disabled={busy || !trimmed}>
              {busy ? t('saving') : t('save')}
            </Button>
          </div>
        </form>
      </div>
    </Scrim>
  )
}
