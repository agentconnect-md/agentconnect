import type { Metadata } from 'next'
import HandbookTopicsView from '@/components/console/views/HandbookTopicsView'

export const metadata: Metadata = { title: 'Topics · AgentConnect' }

export default function Page() {
  return <HandbookTopicsView />
}
