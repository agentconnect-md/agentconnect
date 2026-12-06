import type { Metadata } from 'next'
import { Suspense } from 'react'
import NoteView from '@/components/console/views/NoteView'
import { LoadingState } from '@/components/marks'

export const metadata: Metadata = { title: 'Notes · AgentConnect' }

// The artifact viewer inside reads ?revision via useSearchParams, so it sits under Suspense.
export default function Page() {
  return (
    <Suspense fallback={<LoadingState fill />}>
      <NoteView />
    </Suspense>
  )
}
