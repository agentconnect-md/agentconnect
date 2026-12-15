'use client'

// Renaming a session in place from its page header (session-concept.md §1.2): an empty title restores the automatic one.
import { useMemo, useRef } from 'react'
import { useTranslations } from 'next-intl'
import { ApiError, putSessionTitle, SESSION_TITLE_MAX } from '@/lib/api'
import { useConsoleData } from '@/lib/data-context'
import type { TitleRename } from '@/components/console/EditableTitle'

/** Why a rename failed, in the viewer's words. */
export function useSessionRenameRefusal(): (error: unknown) => string {
  const t = useTranslations('Sessions.rename')
  return (error) => {
    if (error instanceof ApiError && error.status === 403) return t('forbidden')
    if (error instanceof ApiError && error.status === 404) return t('gone')
    return t('failed')
  }
}

/** The header's rename for the session `detail` describes, or undefined while it loads or when the viewer may not rename it. */
export function useSessionRename(detail: { id: string; canRename?: boolean | null } | null | undefined) {
  const { revalidateSessionLists } = useConsoleData()
  const refusal = useSessionRenameRefusal()
  // The page registers the rename with the shell, so it stays one object while the session and permission do.
  const refusalRef = useRef(refusal)
  refusalRef.current = refusal
  const revalidateRef = useRef(revalidateSessionLists)
  revalidateRef.current = revalidateSessionLists
  const sessionId = detail?.id
  const allowed = detail?.canRename === true
  return useMemo((): TitleRename | undefined => {
    if (!sessionId || !allowed) return undefined
    return {
      maxLength: SESSION_TITLE_MAX,
      allowEmpty: true,
      refusal: (error: unknown) => refusalRef.current(error),
      onSave: async (title: string) => {
        await putSessionTitle(sessionId, title)
        // The header reads its title from the list row when there is one, so the lists and the detail refresh before the input closes.
        await revalidateRef.current()
      }
    }
  }, [sessionId, allowed])
}
