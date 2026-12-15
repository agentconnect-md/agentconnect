// No 'use client' here: rendered only by ModalProvider (the client boundary).

// Edits the active org's URL name and display name (PATCH /orgs/:id, owner-only) and deletes it, which the CP refuses while daemons remain.

import { useId, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { ApiError } from '@/lib/api'
import { useOrgs, orgColor, orgUrlPrefix } from '@/lib/org-context'
import { DialogHeader } from '@/components/ui/Dialog'

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/

export default function EditOrgModal({ onClose }: { onClose: () => void }) {
  const fid = useId()
  const { activeOrg, updateOrg, deleteOrg } = useOrgs()
  const t = useTranslations('Settings.organization.editDialog')
  const [slug, setSlug] = useState(activeOrg?.slug ?? '')
  const [name, setName] = useState(activeOrg?.name ?? '')
  const [busy, setBusy] = useState(false)
  const [asking, setAsking] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  if (!activeOrg) return null
  const valid = SLUG_RE.test(slug)
  const nextName = name.trim() // '' clears the display name → server falls back to the slug

  const submit = async () => {
    if (!valid || busy) return
    if (slug === activeOrg.slug && (nextName || null) === (activeOrg.name ?? null)) return onClose()
    setBusy(true)
    setErr(null)
    try {
      await updateOrg(activeOrg.id, { name: nextName, slug })
      onClose()
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setErr(t('slugTaken'))
      else setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  const remove = async () => {
    if (busy) return
    setBusy(true)
    setErr(null)
    try {
      await deleteOrg(activeOrg.id)
      onClose() // the org context moves the console to a remaining org
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setErr(t('hasDaemons'))
      else setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader
        leading={
          <span
            className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] font-sans text-[13px] font-semibold leading-normal text-white"
            style={{ background: orgColor(activeOrg.id) }}
          >
            {(activeOrg.name ?? activeOrg.slug).charAt(0).toUpperCase()}
          </span>
        }
        onClose={onClose}
      >
        {t('title')}
      </DialogHeader>
      <div className="modalbody">
        <div className="fld">
          <label className="fldlbl" htmlFor={`${fid}-name`}>
            {t('name')}
          </label>
          <div className="inp justify-start gap-0">
            <span className="flex-none font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)">
              {orgUrlPrefix()}
            </span>
            <input
              id={`${fid}-name`}
              className="mono min-w-0 flex-1 border-0 bg-transparent font-sans text-[12.5px] normal-nums outline-0"
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
            />
          </div>
          <span className="font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
            {t('slugHint')}
          </span>
        </div>
        <div className="fld mt-[14px]">
          <label className="fldlbl" htmlFor={`${fid}-display-name`}>
            {t('displayName')}
          </label>
          <div className="inp">
            <input
              id={`${fid}-display-name`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={activeOrg.slug}
              className="min-w-0 flex-1 border-0 bg-transparent outline-0 [font:inherit]"
            />
          </div>
          <span className="font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
            {t('displayNameHint')}
          </span>
        </div>
        <div className="mt-[14px] flex items-start gap-2 rounded-md bg-(--surface-sunken) px-3 py-[11px] font-sans text-[12px] font-normal leading-[1.5] text-(--text-tertiary)">
          <Icon name="info" size={14} className="mt-[1px] flex-none" />
          <span>{t('urlWarning')}</span>
        </div>
        <div className="mt-[18px] flex items-center gap-[11px] rounded-[9px] border border-[rgba(220,75,75,.28)] bg-(--status-error-soft) px-[13px] py-3">
          <Icon name="trash" size={16} color="var(--status-error)" className="flex-none" />
          <div className="flex-1">
            <div className="font-sans text-[12.5px] font-semibold leading-normal text-(--text-primary)">
              {t('deleteOrganization')}
            </div>
            <div className="font-sans text-[11.5px] font-normal leading-[1.4] text-(--text-tertiary)">
              {t('removeDaemonsFirst')}
            </div>
          </div>
          <button
            onClick={() => {
              setErr(null)
              setAsking(true)
            }}
            className="flex-none cursor-pointer rounded-[7px] border border-[rgba(220,75,75,.4)] bg-(--surface-card) px-[11px] py-[6px] font-sans text-[12px] font-semibold leading-normal text-(--status-error)"
          >
            {t('delete')}
          </button>
        </div>
        {err && !asking && (
          <div className="mt-3 font-sans text-[12px] font-normal leading-normal text-(--status-error)">{err}</div>
        )}
      </div>
      <div className="modalfoot">
        <div className="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button onClick={() => void submit()}>{busy ? t('saving') : t('save')}</Button>
      </div>
      {asking && (
        <ConfirmationDialog
          title={t('confirm.title', { name: activeOrg.name ?? activeOrg.slug })}
          confirmLabel={t('delete')}
          busy={busy}
          busyLabel={t('deleting')}
          error={err}
          destructive
          onConfirm={() => void remove()}
          onClose={() => {
            setAsking(false)
            setErr(null)
          }}
        >
          {t('confirm.body')}
        </ConfirmationDialog>
      )}
    </>
  )
}
