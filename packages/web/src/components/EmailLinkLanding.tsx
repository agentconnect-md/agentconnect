'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { AuthFrame } from '@/components/Auth'
import { Button } from '@/components/ui'
import { loginWithEmailLink } from '@/lib/auth'
import { EMAIL_RE, notePendingSignIn } from '@/lib/organization-sso'

type Landed = { email: string; token: string } | 'broken' | null

/** Reads the link out of the fragment and takes it off the address bar, so a copied URL or a later reload no longer carries the token. */
function takeLink(): Landed {
  const params = new URLSearchParams(window.location.hash.slice(1))
  const email = params.get('email')?.trim() ?? ''
  const token = params.get('token') ?? ''
  window.history.replaceState(null, '', window.location.pathname)
  return EMAIL_RE.test(email) && token ? { email, token } : 'broken'
}

/** Where a sign-in link opens: the person confirms the address before the token is spent, which a mail scanner that only loads the page never does. */
export default function EmailLinkLanding() {
  const t = useTranslations('Auth.login')
  const [link, setLink] = useState<Landed>(null)
  const [busy, setBusy] = useState(false)

  // Read once: the fragment is gone after the first read, and a development double-mount must not see it missing.
  const taken = useRef(false)
  useEffect(() => {
    if (taken.current) return
    taken.current = true
    setLink(takeLink())
  }, [])

  const requestAnother = (
    <p className="mt-5 text-center">
      <Link
        href="/login/email"
        className="font-sans text-[12.5px] font-medium leading-[1.6] text-(--text-link) no-underline hover:underline"
      >
        {t('requestNewLink')}
      </Link>
    </p>
  )

  if (link === 'broken') {
    return (
      <AuthFrame title={t('linkBrokenTitle')} subtitle={t('linkBroken')}>
        {requestAnother}
      </AuthFrame>
    )
  }

  const go = async () => {
    if (!link || busy) return
    setBusy(true)
    notePendingSignIn({ method: 'link', email: link.email })
    // The page leaves for the identity service; the button keeps its busy state until it does.
    await loginWithEmailLink(link.email, link.token).catch(() => setBusy(false))
  }

  return (
    <AuthFrame title={t('confirmTitle')} subtitle={link ? t('confirmSubtitle', { email: link.email }) : ''}>
      <Button
        disabled={!link || busy}
        className="mt-[26px] h-11 w-full rounded-md text-[14px]"
        onClick={() => void go()}
      >
        {busy && (
          <span
            aria-hidden="true"
            className="h-[14px] w-[14px] flex-none animate-spin rounded-full border-2 border-white/45 border-t-white"
          />
        )}
        {t('continue')}
      </Button>
      {requestAnother}
    </AuthFrame>
  )
}
