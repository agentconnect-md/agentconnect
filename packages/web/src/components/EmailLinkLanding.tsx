'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { AuthFrame } from '@/components/Auth'
import { Button } from '@/components/ui'
import { loginWithEmailLink } from '@/lib/auth'
import { EMAIL_RE, notePendingSignIn, takeSignInLinkAsked } from '@/lib/organization-sso'

type Landed = { email: string; token: string; ask: string | null } | 'broken' | null

/** Reads the link out of the fragment and takes it off the address bar, so a copied URL or a later reload no longer carries the token. */
function takeLink(): Landed {
  const params = new URLSearchParams(window.location.hash.slice(1))
  const email = params.get('email')?.trim() ?? ''
  const token = params.get('token') ?? ''
  window.history.replaceState(null, '', window.location.pathname)
  return EMAIL_RE.test(email) && token ? { email, token, ask: params.get('ask') } : 'broken'
}

/** Where a sign-in link opens. In the browser that asked for the link it goes straight on; anywhere else the person confirms the address first, so a link someone else made them open signs nobody in unasked. */
export default function EmailLinkLanding() {
  const t = useTranslations('Auth.login')
  const [link, setLink] = useState<Landed>(null)
  const [busy, setBusy] = useState(false)
  // Whether the page went on by itself: it then shows no button unless leaving failed.
  const [unasked, setUnasked] = useState(false)

  const redeem = async (landed: { email: string; token: string }) => {
    setBusy(true)
    notePendingSignIn({ method: 'link', email: landed.email })
    // The page leaves for the identity service; it keeps its busy state until it does.
    await loginWithEmailLink(landed.email, landed.token).catch(() => {
      setBusy(false)
      setUnasked(false)
    })
  }

  // Read once: the fragment is gone after the first read, and a development double-mount must not see it missing.
  const taken = useRef(false)
  useEffect(() => {
    if (taken.current) return
    taken.current = true
    const landed = takeLink()
    setLink(landed)
    if (landed && landed !== 'broken' && takeSignInLinkAsked(landed.ask)) {
      setUnasked(true)
      void redeem(landed)
    }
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

  if (unasked && link) {
    return (
      <AuthFrame title={t('signingInTitle')} subtitle={t('confirmSubtitle', { email: link.email })}>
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
      <Button
        disabled={!link || busy}
        className="mt-[26px] h-11 w-full rounded-md text-[14px]"
        onClick={() => link && void redeem(link)}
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
