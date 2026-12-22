import { useState } from 'react'
import { putSessionVisibility, type MutableSessionVisibility, type SessionVisibility } from '@/lib/api'

/** Changing a session's visibility: either way applies at once, since the owner can change it back (§4.3). */
export function useSessionVisibilityChange({
  sessionId,
  effective,
  onChanged
}: {
  sessionId: string
  effective: SessionVisibility
  onChanged: (next: { visibility: SessionVisibility; state: 'pending' | 'applied'; sharedWith: string[] }) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const apply = async (next: MutableSessionVisibility) => {
    setBusy(true)
    setError(null)
    try {
      const result = await putSessionVisibility(sessionId, next)
      onChanged({ visibility: result.visibility, state: result.state, sharedWith: result.sharedWith })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const pick = (next: MutableSessionVisibility) => {
    if (!busy && next !== effective) void apply(next)
  }

  return { busy, error, pick }
}
