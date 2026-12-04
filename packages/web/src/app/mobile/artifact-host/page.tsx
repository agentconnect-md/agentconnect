import type { Metadata } from 'next'
import type { AbstractIntlMessages } from 'next-intl'
import { getTranslations } from 'next-intl/server'
import english from '../../../../messages/en.json'
import chinese from '../../../../messages/zh-CN.json'
import { mergeMessages } from '@/i18n/request'
import type { Locale } from '@/i18n/config'
import { MobileArtifactHost } from './MobileArtifactHost'

// The app's artifact WebView top level (mobile-artifacts.md §4.2): native feeds it over the bridge; proxy.ts keeps it unframed and uncached.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('MobileArtifactHost')
  return { title: t('title'), robots: { index: false, follow: false }, referrer: 'no-referrer' }
}

type Messages = typeof english

/** Only what the body and this page show, in every locale, since native names the locale after load. */
function hostMessages(messages: Messages): AbstractIntlMessages {
  return {
    Artifacts: { viewer: messages.Artifacts.viewer },
    Common: { marks: messages.Common.marks },
    MobileArtifactHost: messages.MobileArtifactHost
  }
}

const MESSAGES: Record<Locale, AbstractIntlMessages> = {
  en: hostMessages(english),
  'zh-CN': hostMessages(mergeMessages(english, chinese))
}

export default function MobileArtifactHostPage() {
  return <MobileArtifactHost messages={MESSAGES} />
}
