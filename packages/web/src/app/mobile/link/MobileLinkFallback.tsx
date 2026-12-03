'use client'

// The code rides the fragment, which never leaves this browser: it is read here only to hand it to the app.
import { useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

/** The custom-scheme link that opens the app on the same QR payload, or null when the fragment carries no code. */
export function appLink(hash: string): string | null {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash
  return new URLSearchParams(fragment).get('c') ? `agentconnect://link#${fragment}` : null
}

export function MobileLinkFallback() {
  const t = useTranslations('MobileLink')
  // Undefined until mounted: the server never sees the fragment.
  const [href, setHref] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    const read = () => setHref(appLink(window.location.hash))
    read()
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])
  const bold = (chunks: ReactNode) => <strong className="font-semibold text-(--text-primary)">{chunks}</strong>

  return (
    <div className="authpage">
      <div className="m-auto flex w-full max-w-[420px] flex-col gap-[16px] rounded-[14px] border border-(--border-default) bg-(--surface-card) p-[28px] font-sans">
        <h1 className="m-0 text-[18px] font-semibold leading-tight text-(--text-primary)">{t('title')}</h1>
        <p className="m-0 text-[14px] leading-normal text-(--text-secondary)">{t.rich('body', { b: bold })}</p>
        {href ? (
          <a href={href} rel="noreferrer" className="dsbtn dsbtn-primary self-start no-underline">
            {t('open')}
          </a>
        ) : href === null ? (
          <p role="alert" className="m-0 text-[13px] leading-normal text-(--status-error)">
            {t('incomplete')}
          </p>
        ) : null}
      </div>
    </div>
  )
}
