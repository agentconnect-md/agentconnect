'use client'

// Shared Knowledge pieces: tag chips and the one-line provenance (organization-knowledge.md §2).

import { useTranslations } from 'next-intl'
import { creatorLabel, type KnowledgeSource, type KnowledgeWriterKind } from '@/lib/api'
import { agentLabel } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useProfile } from '@/lib/profile'

export function TagChips({ values, max }: { values: string[]; max?: number }) {
  if (!values.length) return null
  const shown = max ? values.slice(0, max) : values
  const rest = values.length - shown.length
  return (
    <span className="flex flex-wrap items-center gap-1">
      {shown.map((tag) => (
        <span key={tag} className="badge bg-(--surface-sunken) text-[10px] text-(--text-tertiary)">
          {tag}
        </span>
      ))}
      {rest > 0 && (
        <span className="font-sans text-[10.5px] font-normal leading-normal text-(--text-disabled)">+{rest}</span>
      )}
    </span>
  )
}

const WRITER_KEYS = {
  research: 'research',
  'getting-to-know': 'gettingToKnow',
  conversation: 'conversation',
  person: 'person'
} as const

export interface KnowledgeProvenance {
  source: KnowledgeSource
  writerKind?: KnowledgeWriterKind | null
  sourceAgentId: string | null
  createdByUserId: string | null
  reviewedByUserId: string | null
  autoPublished?: boolean
}

/** "Published by Ada" for a manual revision, "Proposed by dreamer · reviewed by Ada" for a Dream one, "Written by Atlas" for the record, "Published by Atlas without review" for §16.3's. */
export function useProvenanceLabel(): (value: KnowledgeProvenance) => string {
  const t = useTranslations('Knowledge')
  const { agents } = useConsoleData()
  const { me } = useProfile()
  return (value) => {
    if (value.source === 'migration') return t('movedFromMemory')
    if (value.autoPublished) {
      const writer = agents.find((candidate) => candidate.id === value.sourceAgentId)
      return t('publishedWithoutReview', { name: writer ? agentLabel(writer) : t('removedAgent') })
    }
    if (value.source === 'agent') {
      const writer = agents.find((candidate) => candidate.id === value.sourceAgentId)
      const name = writer ? agentLabel(writer) : t('removedAgent')
      // An agent's suggestion an owner accepted names both (organization-knowledge.md §16.1).
      if (value.reviewedByUserId)
        return `${t('proposedBy', { name })} · ${t('reviewedBy', { name: creatorLabel(value.reviewedByUserId, me) })}`
      return value.writerKind
        ? t('writtenByKind', { name, kind: t(`writers.${WRITER_KEYS[value.writerKind]}`) })
        : t('writtenBy', { name })
    }
    if (value.source !== 'dream') return t('publishedBy', { name: creatorLabel(value.createdByUserId, me) })
    const agent = agents.find((candidate) => candidate.id === value.sourceAgentId)
    const proposed = t('proposedBy', { name: agent ? agentLabel(agent) : t('removedAgent') })
    if (!value.reviewedByUserId) return proposed
    return `${proposed} · ${t('reviewedBy', { name: creatorLabel(value.reviewedByUserId, me) })}`
  }
}
