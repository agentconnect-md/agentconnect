'use client'

// A source message's held media (notes.md §7.3): an image inline once scrolled near, a file or voice message as a download.
import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { fetchNotesSourceMedia, type NotesSourceMessageDto } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { saveBlob } from '@/lib/shared-file'

export function fmtMediaBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** True once the element has come near the viewport; true at once where the browser cannot observe. */
function useNear(ref: React.RefObject<Element | null>): boolean {
  const [near, setNear] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || near) return
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true)
      return
    }
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), {
      rootMargin: '200px'
    })
    io.observe(el)
    return () => io.disconnect()
  }, [ref, near])
  return near
}

/** Media of a message that has it; null for one without, which keeps its plain kind badge. */
export function NotesSourceMedia({
  artifactId,
  message,
  kindLabel
}: {
  artifactId: string
  message: NotesSourceMessageDto
  kindLabel: string
}) {
  if (!message.media) return null
  if (message.kind === 'image') return <InlineImage artifactId={artifactId} message={message} kindLabel={kindLabel} />
  if (message.kind === 'file' || message.kind === 'voice')
    return <MediaDownload artifactId={artifactId} message={message} kindLabel={kindLabel} />
  return null
}

function InlineImage({
  artifactId,
  message,
  kindLabel
}: {
  artifactId: string
  message: NotesSourceMessageDto
  kindLabel: string
}) {
  const t = useTranslations('Notes.source')
  const { activeOrg } = useOrgs()
  const holder = useRef<HTMLDivElement>(null)
  const near = useNear(holder)
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  // Fetched and revoked in one effect, so StrictMode's remount never reuses a revoked URL.
  useEffect(() => {
    if (!near) return
    let live = true
    let made: string | null = null
    fetchNotesSourceMedia(artifactId, message.id, activeOrg?.id)
      .then((blob) => {
        if (!live) return
        // Only an image the Control Plane served as one is shown; anything else keeps the kind badge.
        if (!blob.type.startsWith('image/')) return setFailed(true)
        made = URL.createObjectURL(blob)
        setUrl(made)
      })
      .catch(() => live && setFailed(true))
    return () => {
      live = false
      if (made) URL.revokeObjectURL(made)
      setUrl(null)
    }
  }, [near, artifactId, message.id, activeOrg?.id])

  if (failed) return <span className="badge mt-1 bg-(--surface-active) text-(--text-secondary)">{kindLabel}</span>
  return (
    <div ref={holder} className="mt-1" data-notes-media="image">
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="block w-fit max-w-full cursor-zoom-in"
          aria-label={t('openImage')}
        >
          <img
            src={url}
            alt={kindLabel}
            className="block h-auto max-h-[280px] w-auto max-w-full rounded-md border border-(--border-subtle) object-contain max-desktop:max-h-[220px]"
          />
        </a>
      ) : (
        <div className="flex h-[120px] w-[160px] items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-active)">
          <Spinner size={14} />
        </div>
      )}
    </div>
  )
}

function MediaDownload({
  artifactId,
  message,
  kindLabel
}: {
  artifactId: string
  message: NotesSourceMessageDto
  kindLabel: string
}) {
  const t = useTranslations('Notes.source')
  const { activeOrg } = useOrgs()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const media = message.media!
  const voice = message.kind === 'voice'
  const name = media.name || (voice ? `voice-${message.id}.amr` : `file-${message.id}`)
  const detail = voice
    ? media.durationSeconds !== undefined
      ? fmtDuration(media.durationSeconds)
      : fmtMediaBytes(media.size)
    : fmtMediaBytes(media.size)

  const download = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      saveBlob(await fetchNotesSourceMedia(artifactId, message.id, activeOrg?.id), name)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-1 flex min-w-0 flex-col items-start gap-1" data-notes-media={voice ? 'voice' : 'file'}>
      <button
        type="button"
        onClick={() => void download()}
        disabled={busy}
        aria-busy={busy}
        title={t('download', { name })}
        className="inline-flex min-w-0 max-w-full items-center gap-2 rounded-md border border-(--border-default) bg-(--surface-card) px-[10px] py-[6px] font-sans text-[12.5px] font-medium leading-normal text-(--text-primary) transition-colors hover:border-(--border-strong) hover:bg-(--surface-hover) disabled:cursor-default disabled:opacity-55"
      >
        {busy ? <Spinner size={12} /> : <Icon name={voice ? 'mic' : 'file'} size={14} color="var(--text-tertiary)" />}
        <span className="min-w-0 truncate">{voice ? kindLabel : name}</span>
        <span className="flex-none font-normal text-(--text-tertiary)">{detail}</span>
        <Icon name="download" size={13} color="var(--text-tertiary)" />
      </button>
      {failed && (
        <div className="font-sans text-[11.5px] font-medium leading-normal text-(--status-error)">
          {t('downloadFailed')}
        </div>
      )}
    </div>
  )
}
