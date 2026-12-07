'use client'

// The host page's client (mobile-artifacts.md §4.2): one revision from native over the bridge, no sign-in, no CP call, inert without the bridge.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { NextIntlClientProvider, useTranslations, type AbstractIntlMessages } from 'next-intl'
import { Spinner } from '@/components/marks'
import { ArtifactBody } from '@/components/console/artifact/ArtifactBody'
import { ArtifactReportProvider, type ArtifactBodyReport } from '@/components/console/artifact/artifact-report'
import { LOCALES, type Locale } from '@/i18n/config'
import { negotiateLocale } from '@/i18n/locale'
import { artifactsContentDomain } from '@/lib/artifact'
import type { ArtifactFileUrl } from '@/lib/artifact-download'
import {
  createMobileHostClient,
  MobileHostVersionError,
  openMobileHostTransport,
  type MobileHostClient
} from '@/lib/artifact-content/mobile-host-bridge'
import type { HostOpen } from '@/lib/artifact-content/mobile-host-protocol'
import { applyTheme } from '@/lib/theme'

type HostState =
  | { status: 'starting' }
  | { status: 'absent' }
  | { status: 'update' }
  | { status: 'failed' }
  | { status: 'open'; open: HostOpen; client: MobileHostClient }

export function MobileArtifactHost({ messages }: { messages: Record<Locale, AbstractIntlMessages> }) {
  const [state, setState] = useState<HostState>({ status: 'starting' })
  useEffect(() => {
    // Read once, before anything renders into this document, so no element or frame can stand in for it.
    const transport = openMobileHostTransport(window)
    if (!transport) {
      setState({ status: 'absent' })
      return
    }
    let live = true
    const client = createMobileHostClient(transport, () => live && setState({ status: 'update' }))
    client.hello().then(
      (open) => live && setState({ status: 'open', open, client }),
      (error: unknown) => {
        if (!live || error instanceof MobileHostVersionError) return
        client.report({ t: 'failed', message: 'the app did not name a revision' })
        setState({ status: 'failed' })
      }
    )
    return () => {
      live = false
      client.close()
    }
  }, [])

  if (state.status === 'open') return <HostedArtifact open={state.open} client={state.client} messages={messages} />
  if (state.status === 'starting')
    return (
      <div className="flex min-h-dvh items-center justify-center bg-(--surface-card)" aria-busy="true">
        <Spinner size={30} />
      </div>
    )
  return <HostNotice problem={state.status} />
}

function HostNotice({ problem }: { problem: 'absent' | 'update' | 'failed' }) {
  const t = useTranslations('MobileArtifactHost')
  const copy = {
    absent: { title: t('absentTitle'), body: t('absentBody') },
    update: { title: t('updateTitle'), body: t('updateBody') },
    failed: { title: t('title'), body: t('failed') }
  }[problem]
  return (
    <div className="authpage" data-host-state={problem}>
      <div className="m-auto flex w-full max-w-[420px] flex-col gap-[16px] rounded-[14px] border border-(--border-default) bg-(--surface-card) p-[28px] font-sans">
        <h1 className="m-0 text-[18px] font-semibold leading-tight text-(--text-primary)">{copy.title}</h1>
        <p className="m-0 text-[14px] leading-normal text-(--text-secondary)">{copy.body}</p>
      </div>
    </div>
  )
}

function HostedArtifact({
  open,
  client,
  messages
}: {
  open: HostOpen
  client: MobileHostClient
  messages: Record<Locale, AbstractIntlMessages>
}) {
  const locale = negotiateLocale(null, open.lang)
  // The deployment's own content domain, from this page's runtime config; native never names one.
  const [contentDomain] = useState(() => artifactsContentDomain())
  useEffect(() => {
    applyTheme(open.theme)
    document.documentElement.lang = LOCALES[locale].htmlLang
    document.title = open.title
  }, [open.theme, open.title, locale])
  const fileUrl = useMemo<ArtifactFileUrl>(() => (path) => client.sign(path), [client])
  const onPath = useCallback((path: string | null) => client.report({ t: 'path', path }), [client])
  const onReport = useCallback((report: ArtifactBodyReport) => client.report(report), [client])
  return (
    <NextIntlClientProvider locale={locale} messages={messages[locale]}>
      <ArtifactReportProvider value={onReport}>
        <main className="flex h-dvh flex-col overflow-hidden bg-(--surface-card)" data-host-state="open">
          <ArtifactBody
            artifactId={open.artifactId}
            revision={open.revision}
            title={open.title}
            download={null}
            contentDomain={contentDomain}
            path={open.path}
            onPath={onPath}
            fileUrl={fileUrl}
            formFactor={open.formFactor}
            notes={open.notes}
            // The app shows its own notice when a site falls back to its first page.
            siteNotice={false}
          />
        </main>
      </ArtifactReportProvider>
    </NextIntlClientProvider>
  )
}
