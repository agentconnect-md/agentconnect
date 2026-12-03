'use client'

import { useEffect } from 'react'
import { isUntrackedPage } from '@/lib/analytics'
import { startBrowserOpenTelemetry } from '@/lib/observability'

export function BrowserTelemetry() {
  useEffect(() => {
    if (!isUntrackedPage(window.location.pathname)) startBrowserOpenTelemetry()
  }, [])

  return null
}
