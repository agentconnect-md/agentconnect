import { useEffect, useRef } from 'react'
import { readComposerDraft, writeComposerDraft } from '@/lib/composer-draft'

/** Keep a composer's draft in this tab's storage under `storageId`: restored once when memory holds none, then written as it changes. */
export function usePersistedDraft(storageId: string, draft: string, restore: (text: string) => void): void {
  const restoredFor = useRef<string | null>(null)
  const restoring = useRef(false)
  const restoreRef = useRef(restore)
  restoreRef.current = restore
  useEffect(() => {
    if (restoredFor.current === storageId) return
    restoredFor.current = storageId
    const stored = readComposerDraft(storageId)
    restoring.current = !!stored && !draft
    if (restoring.current) restoreRef.current(stored)
  }, [storageId, draft])
  useEffect(() => {
    // This render's empty draft predates the restore above, so it must not erase what is being restored.
    if (restoring.current && !draft) return
    restoring.current = false
    if (restoredFor.current === storageId) writeComposerDraft(storageId, draft)
  }, [storageId, draft])
}
