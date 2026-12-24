'use client'

// `/notes/[id]`: the artifact page opened from the Notes list, whose way back is that list (notes.md §7.3).
import ArtifactView from '@/components/console/views/ArtifactView'

export default function NoteView() {
  return <ArtifactView from="notes" />
}
