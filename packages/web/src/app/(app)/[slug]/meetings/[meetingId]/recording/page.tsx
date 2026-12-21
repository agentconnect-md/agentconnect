import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import MeetingRecordingView from '@/components/console/views/MeetingRecordingView'

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('MeetingRecording')
  return { title: `${t('crumb')} · AgentConnect` }
}

export default function Page() {
  return <MeetingRecordingView />
}
