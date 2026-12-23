'use client'

import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import type { Session } from '@/lib/data'

/** The kinds of session named wherever one is shown: an Auto conversation's coordinator (auto-session-mode.md §11) and a meeting's conversation (google-meeting-service.md §14). */
export type SessionKindName = 'coordinator' | 'meeting'

const ICON: Record<SessionKindName, string> = { coordinator: 'network', meeting: 'video' }

export const sessionKindName = (session: Pick<Session, 'coordinator' | 'meeting'>): SessionKindName | null =>
  session.coordinator ? 'coordinator' : session.meeting ? 'meeting' : null

/** The kind as a badge beside a session's title in a list. */
export function SessionKindTag({ session }: { session: Pick<Session, 'coordinator' | 'meeting'> }) {
  const t = useTranslations('Sessions')
  const kind = sessionKindName(session)
  if (!kind) return null
  return (
    <span
      {...{ [`data-${kind}-tag`]: '' }}
      title={t(`${kind}.hint`)}
      className="badge flex-none bg-(--surface-active) text-(--text-tertiary)"
    >
      {t(`${kind}.label`)}
    </span>
  )
}

/** The kind's icon, as the page's header and the sessions panel mark it. */
export function SessionKindIcon({ kind, size }: { kind: SessionKindName; size: number }) {
  return <Icon name={ICON[kind]} size={size} />
}
