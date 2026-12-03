import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import { MobileLinkFallback } from './MobileLinkFallback'

// A QR sign-in link opened in a browser instead of the app (mobile-devices-qr-login.md §3.2); the hosted console serves `/mobile` elsewhere.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('MobileLink')
  return { title: t('title'), robots: { index: false, follow: false }, referrer: 'no-referrer' }
}

export default function MobileLinkPage() {
  return <MobileLinkFallback />
}
