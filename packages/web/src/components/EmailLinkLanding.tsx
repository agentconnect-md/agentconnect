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

/** Where a sign-in link opens: it names the address and goes straight on to the identity service; the button is there only when leaving failed. */
export default function EmailLinkLanding() {
  const t = useTranslations('Auth.login')
  const [link, setLink] = useState<Landed>(null)
  const [busy, setBusy] = useState(true)

  const redeem = async (landed: { email: string; token: string }) => {
    setBusy(true)
    notePendingSignIn({ method: 'link', email: landed.email })
    // The page leaves for the identity service; it keeps its busy state until it does.
    await loginWithEmailLink(landed.email, landed.token).catch(() => setBusy(false))
  }

  // Read once: the fragment is gone after the first read, and a development double-mount must not see it missing.
  const taken = useRef(false)
  useEffect(() => {
    if (taken.current) return
    taken.current = true
    const landed = takeLink()
    setLink(landed)
    if (landed && landed !== 'broken') void redeem(landed)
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

  if (busy) {
    return (
      <AuthFrame title={t('signingInTitle')} subtitle={link ? t('confirmSubtitle', { email: link.email }) : ''}>
        <div role="status" aria-label={t('signingInTitle')} className="mt-[26px] flex justify-center">
          <span
            aria-hidden="true"
            className="h-5 w-5 animate-spin rounded-full border-2 border-(--border-default) border-t-(--brand)"
          />
        </div>
      </AuthFrame>
    )
  }

  return (
    <AuthFrame title={t('confirmTitle')} subtitle={link ? t('confirmSubtitle', { email: link.email }) : ''}>
      <Button className="mt-[26px] h-11 w-full rounded-md text-[14px]" onClick={() => link && void redeem(link)}>
        {t('continue')}
      </Button>
      {requestAnother}
    </AuthFrame>
  )
}
