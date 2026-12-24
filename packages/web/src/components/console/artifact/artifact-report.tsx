'use client'

// What a body tells an embedder about its drawing (mobile-artifacts.md §4.2); the console listens to none of it.
import { createContext, useContext, useEffect, useRef } from 'react'
import type { HostEventBody } from '@/lib/artifact-content/mobile-host-protocol'

/** One state of a body: a viewer's answer, a fallback, done drawing, or the entry failed. */
export type ArtifactBodyReport = Exclude<HostEventBody, { t: 'path' }>

const ReportContext = createContext<((report: ArtifactBodyReport) => void) | null>(null)

export const ArtifactReportProvider = ReportContext.Provider

/** Whether an embedder listens, so failures are its to show. */
export function useEmbedded(): boolean {
  return useContext(ReportContext) !== null
}

/** Report these states once each time they change, to whoever provides a listener. */
export function useArtifactReports(reports: readonly ArtifactBodyReport[]): void {
  const listener = useContext(ReportContext)
  const latest = useRef(listener)
  useEffect(() => {
    latest.current = listener
  })
  const key = JSON.stringify(reports)
  useEffect(() => {
    if (!latest.current) return
    for (const report of JSON.parse(key) as ArtifactBodyReport[]) latest.current(report)
  }, [key])
}

/** `useArtifactReports` as an element, for a branch that returns early. */
export function ArtifactReport({ reports }: { reports: readonly ArtifactBodyReport[] }) {
  useArtifactReports(reports)
  return null
}
