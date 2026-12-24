'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { AuthFrame, useLastSignIn } from '@/components/Auth'
import AuthEmailForm from '@/components/AuthEmailForm'
import { ApiError, lookupSignIn } from '@/lib/api'
import { loginWithSso } from '@/lib/auth'
import { clearSsoTest, EMAIL_RE, notePendingSignIn } from '@/lib/organization-sso'

type LookupNotice = 'noConnection' | 'tooMany' | 'failed'

const NOTICE = { noConnection: 'noSsoForEmail', tooMany: 'tooMany', failed: 'lookupFailed' } as const

/** The SSO page: an address routes to the connector its domain's organization owns. */
export default function SsoSignIn() {
  const t = useTranslations('Auth.login')
  const last = useLastSignIn(true)
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<LookupNotice | null>(null)

  // The remembered address arrives after hydration; it never replaces one being typed.
  useEffect(() => {
    if (last?.method === 'email') setEmail((current) => current || last.email)
  }, [last])

  const submit = async () => {
    const address = email.trim()
    if (busy || !EMAIL_RE.test(address)) return
    setBusy(true)
    setNotice(null)
    try {
      const connector = await lookupSignIn(address, AbortSignal.timeout(10_000))
      if (!connector) {
        setNotice('noConnection')
        setBusy(false)
        return
      }
      notePendingSignIn({ method: 'email', email: address })
      // The page leaves for the identity provider; the button keeps its busy state until it does.
      clearSsoTest()
      await loginWithSso(connector.connectorId, address)
    } catch (error) {
      setNotice(error instanceof ApiError && error.status === 429 ? 'tooMany' : 'failed')
      setBusy(false)
    }
  }

  const failed = notice === 'tooMany' || notice === 'failed'

  return (
    <AuthFrame title={t('ssoTitle')} subtitle={t('ssoSubtitle')}>
      <AuthEmailForm
        label={t('workEmail')}
        placeholder={t('emailPlaceholder')}
        value={email}
        onChange={(value) => {
          setEmail(value)
          setNotice(null)
        }}
        busy={busy}
        notice={notice ? { text: t(NOTICE[notice]), failed } : null}
        submitLabel={t('continue')}
        onSubmit={() => void submit()}
      />
      <p className="mt-5 text-center">
        <Link
          href="/login"
          className="font-sans text-[12.5px] font-medium leading-[1.6] text-(--text-link) no-underline hover:underline"
        >
          {t('otherOptions')}
        </Link>
      </p>
    </AuthFrame>
  )
}
