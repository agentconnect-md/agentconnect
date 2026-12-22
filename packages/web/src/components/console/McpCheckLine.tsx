'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { fetchMcpToolCatalog, refreshMcpToolCatalog, type McpToolCatalogDto } from '@/lib/api'
import { isCatalogStale, isKnownCatalogFailure } from '@/lib/mcp-tool-permissions'
import { formatRelative } from '@/i18n/format'
import { Icon } from '@/components/ui'

/** A registry server's last check (its tool catalog fetch) under its attached row: the tool count and age, or why it failed. */
export function McpCheckLine({
  providerId,
  providerName,
  canCheck,
  revision
}: {
  providerId: string
  providerName: string
  /** Whether the caller may ask for a new check; others see the last result only. */
  canCheck: boolean
  /** Changes with the server's address or credential, whose earlier result no longer answers for it. */
  revision: string
}) {
  const t = useTranslations('Agents.detail.toolPermissions')
  const format = useFormatter()
  const [catalog, setCatalog] = useState<McpToolCatalogDto | null>(null)
  // A stored result that cannot be read says nothing about the server, so it is told apart from a failed check.
  const [problem, setProblem] = useState<{ kind: 'read' | 'check'; message: string } | null>(null)
  const [checking, setChecking] = useState(false)
  // Only the newest request may write state; an unmount or a later request retires the earlier ones.
  const latest = useRef(0)
  const seenRevision = useRef<string | null>(null)

  const run = useCallback(
    async (kind: 'read' | 'check'): Promise<McpToolCatalogDto | null> => {
      const id = ++latest.current
      setProblem(null)
      setChecking(kind === 'check')
      try {
        const result = await (kind === 'check' ? refreshMcpToolCatalog(providerId) : fetchMcpToolCatalog(providerId))
        if (id !== latest.current) return null
        setCatalog(result)
        setChecking(false)
        return result
      } catch (e) {
        if (id !== latest.current) return null
        setProblem({ kind, message: e instanceof Error ? e.message : String(e) })
        setChecking(false)
        return null
      }
    },
    [providerId]
  )

  // Read the stored result first and check when it is missing or over a day old; a changed server is checked at once.
  useEffect(() => {
    const changed = seenRevision.current !== null && seenRevision.current !== revision
    seenRevision.current = revision
    if (changed && canCheck) void run('check')
    else
      void run('read').then((stored) => {
        if (stored && canCheck && isCatalogStale(stored.fetchedAt, Date.now())) void run('check')
      })
    return () => {
      latest.current++
    }
  }, [revision, canCheck, run])

  if (!catalog && !problem && !checking) return null

  const failure = catalog?.failure
  const reason =
    problem?.kind === 'check'
      ? problem.message
      : failure && (isKnownCatalogFailure(failure) ? t(`failures.${failure}`) : t('failures.other', { code: failure }))
  const when = catalog?.fetchedAt ? formatRelative(format, new Date(catalog.fetchedAt), Date.now()) : null
  const unread = problem?.kind === 'read'
  const failed = !checking && !unread && !!reason
  let text = t('check.never')
  if (checking) text = t('check.checking')
  else if (unread) text = t('check.unread')
  else if (reason) text = [t('check.failed', { reason }), ...(when ? [t('check.lastWorked', { when })] : [])].join(' ')
  else if (when) text = t('check.ok', { count: catalog?.tools.length ?? 0, when })

  return (
    <div
      data-testid="mcp-check-line"
      className="-mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 pr-4 pb-3 pl-[57px] font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)"
    >
      <Icon
        name={failed ? 'triangle-exclamation-point' : 'plug'}
        size={13}
        className={failed ? 'flex-none text-(--status-error)' : 'flex-none'}
      />
      <span className={failed ? 'min-w-0 flex-1 text-(--status-error)' : 'min-w-0 flex-1'}>{text}</span>
      {canCheck && (
        <button
          type="button"
          onClick={() => void run('check')}
          disabled={checking}
          aria-label={t('check.againFor', { name: providerName })}
          className="ml-auto cursor-pointer border-0 bg-transparent p-0 font-sans text-[12px] font-medium leading-normal text-(--text-link) hover:underline disabled:cursor-default disabled:opacity-50"
        >
          {t('check.again')}
        </button>
      )}
    </div>
  )
}
