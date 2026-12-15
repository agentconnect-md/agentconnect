'use client'

// Cards that arrive live in a transcript, which let an open viewer follow its artifact's new revision (artifacts.md §11.4).
import { useCallback, useEffect, useRef } from 'react'
import { useSWRConfig } from 'swr'
import type { Turn } from '@/components/console/session-turns'
import type { ArtifactMarker } from '@/lib/artifact'
import type { ArtifactViewerState } from '@/lib/artifact-viewer-url'
import { consoleKeys } from '@/lib/swr-keys'
import { useArtifactOpener } from './artifact-opener'

/** What one pass over a transcript knew: its turns' keys and every card's `artifact:revision`. */
export interface ArrivalSnapshot {
  keys: ReadonlySet<string>
  seen: ReadonlySet<string>
}

const markerKey = (marker: ArtifactMarker): string => `${marker.artifactId}:${marker.revision}`

/** The cards that arrived since `prev`, oldest first; the first pass, a reset and history pages arrive nothing. */
export function artifactArrivals(
  prev: ArrivalSnapshot | null,
  turns: readonly Turn[]
): { next: ArrivalSnapshot; arrived: ArtifactMarker[] } {
  const cards: { marker: ArtifactMarker; at: number }[] = []
  turns.forEach((turn, at) => {
    if (turn.kind !== 'bot') return
    for (const step of turn.steps) if (step.artifact) cards.push({ marker: step.artifact, at })
  })
  const seen = new Set(prev?.seen)
  for (const card of cards) seen.add(markerKey(card.marker))
  const next = { keys: new Set(turns.map((turn) => turn.key)), seen }
  if (!prev) return { next, arrived: [] }
  // An earlier page lands before the first turn the last pass knew, so only what follows that turn is new.
  const from = prev.keys.size === 0 ? 0 : turns.findIndex((turn) => prev.keys.has(turn.key))
  if (from < 0) return { next, arrived: [] }
  const arrived: ArtifactMarker[] = []
  const added = new Set<string>()
  for (const { marker, at } of cards) {
    const key = markerKey(marker)
    if (at < from || prev.seen.has(key) || added.has(key)) continue
    added.add(key)
    arrived.push(marker)
  }
  return { next, arrived }
}

/** Watches one transcript's turns once `ready` (its first page read) and tells the page's opener what arrived. */
export function ArtifactArrivals({ turns, ready, scope }: { turns: readonly Turn[]; ready: boolean; scope: string }) {
  const opener = useArtifactOpener()
  const snapshot = useRef<{ scope: string; at: ArrivalSnapshot } | null>(null)
  useEffect(() => {
    if (!ready) return
    const prev = snapshot.current?.scope === scope ? snapshot.current.at : null
    const { next, arrived } = artifactArrivals(prev, turns)
    snapshot.current = { scope, at: next }
    if (arrived.length > 0) opener?.arrived?.(arrived)
  }, [turns, ready, scope, opener])
  return null
}

/** Rereads the artifact the viewer shows when a card for it arrives, so the viewer moves to the new revision. */
export function useArtifactFollow({
  orgId,
  viewer
}: {
  orgId: string | undefined
  viewer: ArtifactViewerState | null
}): (markers: readonly ArtifactMarker[]) => void {
  const { mutate } = useSWRConfig()
  const live = useRef({ viewer, orgId })
  live.current = { viewer, orgId }
  return useCallback(
    (markers: readonly ArtifactMarker[]) => {
      const { viewer: shown, orgId: org } = live.current
      if (shown && markers.some((marker) => marker.artifactId === shown.artifactId))
        void mutate(consoleKeys.artifact(org, shown.artifactId))
    },
    [mutate]
  )
}
