'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/** How long a copy button reads Copied. */
export const COPIED_MS = 1500

/** Copies text and remembers, for COPIED_MS, which `key` was copied; a refused clipboard returns false and changes nothing. */
export function useCopy(): {
  copied: string | null
  copy: (text: string, key?: string) => Promise<boolean>
  reset: () => void
} {
  const [copied, setCopied] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const reset = useCallback(() => {
    clearTimeout(timer.current)
    setCopied(null)
  }, [])
  const copy = useCallback(async (text: string, key = 'copied') => {
    try {
      if (!navigator.clipboard) return false
      await navigator.clipboard.writeText(text)
    } catch {
      return false
    }
    clearTimeout(timer.current)
    setCopied(key)
    timer.current = setTimeout(() => setCopied(null), COPIED_MS)
    return true
  }, [])
  return { copied, copy, reset }
}
