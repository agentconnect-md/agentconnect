import type { Metadata, Viewport } from 'next'
import { NextIntlClientProvider } from 'next-intl'
import { getLocale, getMessages, getTranslations } from 'next-intl/server'
import './globals.css'
import { Analytics } from '@/components/Analytics'
import { BrowserTelemetry } from '@/components/BrowserTelemetry'
import { BrowserTimeZoneProvider } from '@/i18n/browser-time-zone'
import { LOCALES, type Locale } from '@/i18n/config'
import { CHUNK_RECOVERY_INIT } from '@/lib/chunk-recovery'
import { pageTitleMetadata } from '@/lib/page-title'
import { PublicEnvScript } from '@/lib/public-env'

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Common.metadata')
  return {
    ...pageTitleMetadata(),
    description: t('description'),
    robots: { index: false, follow: false }
  }
}

// The on-screen keyboard shrinks the layout viewport, so the fixed shell ends at the keyboard instead of panning under it.
export const viewport: Viewport = { width: 'device-width', initialScale: 1, interactiveWidget: 'resizes-content' }

// Render per request so runtime environment and locale preferences stay current.
export const dynamic = 'force-dynamic'

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const locale = (await getLocale()) as Locale
  const messages = await getMessages()
  const meta = LOCALES[locale]

  return (
    // The app layout sets data-theme before hydration, so this attribute intentionally differs from SSR.
    <html lang={meta.htmlLang} dir={meta.dir} suppressHydrationWarning>
      <head>
        {/* Registered before the page's async chunks can fail, so a page caught mid-rollout reloads instead of hanging. */}
        <script dangerouslySetInnerHTML={{ __html: CHUNK_RECOVERY_INIT }} />
        <PublicEnvScript />
      </head>
      <body>
        <NextIntlClientProvider messages={messages}>
          <BrowserTimeZoneProvider>
            <Analytics />
            <BrowserTelemetry />
            {children}
          </BrowserTimeZoneProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  )
}
