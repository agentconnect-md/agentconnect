import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import { SharedFolderPage } from '@/components/console/artifact/SharedFolderPage'

// A public folder's address (artifacts.md §15): never indexed, and its token never leaves in a Referer.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Artifacts.sharePage')
  return { title: t('folderMetadataTitle'), robots: { index: false, follow: false }, referrer: 'no-referrer' }
}

export default async function SharedFolderRoute({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  return <SharedFolderPage token={token} />
}
