'use client'

// The pending-suggestion count on the Knowledge nav item, for owners, who alone review them (organization-knowledge.md §2).

import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { listOrganizationSuggestions } from '@/lib/api'
import { consoleKeys } from '@/lib/swr-keys'
import { useOrgs } from '@/lib/org-context'

export function KnowledgeSuggestionCount() {
  const t = useTranslations('Knowledge')
  const { activeOrg, myRole } = useOrgs()
  // The Suggestions tab's key, so a decision made there updates this count too.
  const { data } = useSWR(
    myRole === 'owner' ? consoleKeys.organizationSuggestions(activeOrg?.id, 'pending') : null,
    ([, , , state]) => listOrganizationSuggestions({ state })
  )
  const count = data?.length ?? 0
  if (!count) return null
  return (
    <span
      className="ml-auto rounded-full bg-(--brand) px-[6px] text-[11px] text-white"
      aria-label={t('navCount', { count })}
    >
      {count}
    </span>
  )
}
