// No 'use client' here: reached only from the console's client trees, exactly like `registry.ts`.

import { useTranslations } from 'next-intl'
import { useCallback } from 'react'
import { platName, sessionPlatform } from '@/lib/data'
import type { WebUnnamedSubject } from './contract'
import { platformUnnamedLabel } from './registry'

/** The localized label for a conversation or person its platform never names, or undefined to show what the caller has. */
export type UnnamedLabeler = (platform: string | undefined, subject: WebUnnamedSubject) => string | undefined

/** The console's unnamed-label resolver: its own chat by name, a module's readable id as it is, or its noun with a short id tag, in the viewer's locale. */
export function useUnnamedLabel(): UnnamedLabeler {
  const t = useTranslations('Platforms')
  return useCallback(
    (platform, subject) => {
      if (platform === 'webchat') return subject.kind === 'place' ? t('chat') : undefined
      const label = platformUnnamedLabel(platform, subject)
      if (!label) return undefined
      return 'text' in label ? label.text : t(`unnamed.${label.key}`, { tag: label.tag })
    },
    [t]
  )
}

/** A session source's name: the console's own chat in the viewer's locale, any other source by its product name. */
export function useSourceName(): (platform: string) => string {
  const t = useTranslations('Platforms')
  return useCallback((platform) => (sessionPlatform({ platform }) === 'webchat' ? t('chat') : platName(platform)), [t])
}
