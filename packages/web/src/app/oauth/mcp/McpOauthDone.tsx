'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui'
import { Spinner, Wordmark } from '@/components/marks'
import { MCP_OAUTH_MESSAGE, isMcpOauthResult, type McpOauthResult } from '@/lib/mcp-provider-oauth'

export default function McpOauthDone() {
  const t = useTranslations('Tools.mcp.oauthResult')
  const [result, setResult] = useState<McpOauthResult | null>(null)
  useEffect(() => {
    const value = new URLSearchParams(window.location.search).get('mcpOauth')
    const outcome = isMcpOauthResult(value) ? value : 'state_invalid'
    // A popup hands the outcome to the console that opened it and closes; a window left open shows it here.
    if (window.opener) {
      window.opener.postMessage({ type: MCP_OAUTH_MESSAGE, result: outcome }, window.location.origin)
      window.close()
    }
    setResult(outcome)
  }, [])
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-5 bg-(--surface-app) p-6">
      <Wordmark />
      {result === null ? (
        <Spinner size={24} />
      ) : (
        <>
          <p className="font-sans text-[14px] font-normal leading-[1.5] text-(--text-secondary)">{t(result)}</p>
          <Button onClick={() => window.close()}>{t('close')}</Button>
        </>
      )}
    </main>
  )
}
