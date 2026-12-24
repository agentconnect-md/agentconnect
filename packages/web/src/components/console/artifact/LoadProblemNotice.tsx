'use client'

// What an artifact that did not open says: why, and Try again where that can help (artifacts.md §11.8).
import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui'
import { ArtifactBodyNotice } from './ArtifactBodyNotice'
import type { LoadProblem } from './useLoadRetry'

export function LoadProblemNotice({ problem, children }: { problem: LoadProblem; children?: ReactNode }) {
  const t = useTranslations('Artifacts.problem')
  const passes = problem.retry !== undefined
  return (
    <ArtifactBodyNotice icon={passes ? 'triangle-exclamation-point' : 'file-x'} tone="error">
      <span data-load-problem={problem.failure}>{t(problem.failure)}</span>
      {problem.retry ? (
        <Button variant="secondary" size="sm" onClick={problem.retry}>
          {t('tryAgain')}
        </Button>
      ) : null}
      {children}
    </ArtifactBodyNotice>
  )
}
