'use client'

import type { ReactNode } from 'react'
import { Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'

/** A centred line in place of an artifact's body. */
export function ArtifactBodyNotice({
  icon,
  tone,
  children
}: {
  icon: string
  tone: 'muted' | 'error'
  children: ReactNode
}) {
  return (
    <div
      role={tone === 'error' ? 'alert' : undefined}
      className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center font-sans text-[13px] font-normal leading-[1.55] text-(--text-secondary)"
    >
      <Icon name={icon} size={22} color={tone === 'error' ? 'var(--amber-500)' : 'var(--text-tertiary)'} />
      {children}
    </div>
  )
}

export function ArtifactBodyLoading() {
  return (
    <div className="flex flex-1 items-center justify-center py-12" aria-busy="true">
      <Spinner size={30} />
    </div>
  )
}
