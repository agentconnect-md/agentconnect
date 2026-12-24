'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import useSWR from 'swr'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { Button } from '@/components/ui'
import { CopyButton } from '@/components/ui/CopyButton'
import { cpRestBase, fetchDirectory, manageDirectory, type DirectoryAction } from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'

export function DirectoryCard({ orgId }: { orgId: string }) {
  const t = useTranslations('Settings.directory')
  const { data, mutate, error: loadError } = useSWR(consoleKeys.directory(orgId), () => fetchDirectory(orgId))
  const [email, setEmail] = useState('')
  const [token, setToken] = useState('')
  const [pending, setPending] = useState<Exclude<DirectoryAction, { action: 'issue' }> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)
  if (loadError)
    return (
      <p role="alert" className="mt-3 text-sm text-(--status-error)">
        {t('error')}
      </p>
    )
  if (!data) return null
  const endpoint = cpRestBase().replace(/\/api\/v1$/, '/v1') + '/scim/v2'
  async function save(action: DirectoryAction) {
    if (busy) return
    setBusy(true)
    setError('')
    setSuccess(false)
    try {
      const { token: issued, ...state } = await manageDirectory(orgId, action)
      setPending(null)
      setToken(issued ?? '')
      if (action.action === 'adopt') {
        setEmail('')
        setSuccess(true)
      }
      await mutate(state, false)
    } catch {
      setError(action.action === 'adopt' ? t('transferError') : t('error'))
    } finally {
      setBusy(false)
    }
  }
  const copy = (value: string) => (
    <div className="flex min-w-0 items-center gap-2 rounded-md border border-(--border-subtle) bg-(--surface-sunken) py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 text-xs break-all select-all">{value}</code>
      <CopyButton
        text={value}
        ariaLabel={t('copy')}
        className="iconbtn h-7 w-7 shrink-0 border-transparent bg-transparent"
      />
    </div>
  )
  return (
    <section className="card mt-[18px]">
      <div className="cardhead justify-between">
        <span className="cardtitle">{t('title')}</span>
        {data.canManage && data.tokens.length < 2 && (
          <Button size="xs" disabled={busy} onClick={() => save({ action: 'issue' })}>
            {t('issue')}
          </Button>
        )}
      </div>
      <div className="space-y-3 px-4 py-3 font-sans text-[13px] leading-normal text-(--text-secondary)">
        <p>
          {data.source === 'deployment'
            ? t('deployment')
            : !data.ready
              ? t('setup')
              : data.canManage
                ? t('description')
                : t('readOnly')}
        </p>
        {data.ready && (
          <div className="space-y-1">
            <span className="fldlbl">{t('endpoint')}</span>
            {copy(endpoint)}
          </div>
        )}
        {data.tokens.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center justify-between gap-2">
            <span>{t('expires', { tail: item.tail, date: item.expiresAt.slice(0, 10) })}</span>
            <Button
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => setPending({ action: 'revoke', tokenId: item.id })}
            >
              {t('revoke')}
            </Button>
          </div>
        ))}
        {data.canManage && (
          <details>
            <summary className="cursor-pointer">{t('transfer')}</summary>
            <form
              className="mt-2 flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                setPending({ action: 'adopt', email: email.trim() })
              }}
            >
              <label className="inp min-w-0 flex-1">
                <input
                  type="email"
                  required
                  aria-label={t('email')}
                  className="min-w-0 flex-1 border-0 bg-transparent font-[inherit] outline-none"
                  placeholder={t('email')}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </label>
              <Button type="submit" variant="secondary" size="xs" disabled={busy || !email.trim()}>
                {t('transfer')}
              </Button>
            </form>
          </details>
        )}
        {success && <p role="status">{t('transferred')}</p>}
        {error && !pending && (
          <p role="alert" className="text-(--status-error)">
            {error}
          </p>
        )}
      </div>
      {token && (
        <ConfirmationDialog title={t('issued')} cancelLabel={t('done')} onClose={() => setToken('')}>
          <p className="mb-3">{t('once')}</p>
          {copy(token)}
        </ConfirmationDialog>
      )}
      {pending && (
        <ConfirmationDialog
          title={t(pending.action === 'adopt' ? 'transfer' : 'revoke')}
          confirmLabel={t(pending.action === 'adopt' ? 'transfer' : 'revoke')}
          busy={busy}
          destructive
          error={error}
          onClose={() => {
            setPending(null)
            setError('')
          }}
          onConfirm={() => save(pending)}
        >
          {pending.action === 'adopt' ? t('confirmTransfer', { email: pending.email }) : t('confirmRevoke')}
        </ConfirmationDialog>
      )}
    </section>
  )
}
