'use client'

import { useEffect } from 'react'
import {
  applyTheme,
  clearThemeAttr,
  DARK_QUERY,
  getStoredThemePreference,
  resolveTheme,
  systemPrefersDark
} from '@/lib/theme'

/** Keeps a page outside the console shell on the console's stored or system theme, and drops it when the page leaves. */
export default function ThemeSync() {
  useEffect(() => {
    const apply = () => applyTheme(resolveTheme(getStoredThemePreference(), systemPrefersDark()))
    apply()
    const mql = window.matchMedia?.(DARK_QUERY)
    mql?.addEventListener('change', apply)
    return () => {
      mql?.removeEventListener('change', apply)
      clearThemeAttr()
    }
  }, [])
  return null
}
