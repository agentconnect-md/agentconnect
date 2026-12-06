import type { Metadata } from 'next'
import { Suspense } from 'react'
import NotesView from '@/components/console/views/NotesView'
import { LoadingState } from '@/components/marks'

export const metadata: Metadata = { title: 'Notes · AgentConnect' }

// NotesView reads its filters via useSearchParams, so it sits under Suspense.
export default function Page() {
  return (
    <Suspense fallback={<LoadingState fill />}>
      <NotesView />
    </Suspense>
  )
}
