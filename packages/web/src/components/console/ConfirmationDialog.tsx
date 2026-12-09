'use client'

import { type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui'
import { Dialog, DialogBody, DialogFooter, DialogHeader, useOverlayRoot } from '@/components/ui/Dialog'

export function ConfirmationDialog({
  title,
  children,
  confirmLabel,
  cancelLabel,
  busy = false,
  busyLabel = 'Saving…',
  error,
  destructive = false,
  onConfirm,
  onClose
}: {
  title: string
  children: ReactNode
  /** Without `onConfirm` the dialog only explains, and offers no confirmation. */
  confirmLabel?: string
  /** Replaces Cancel where the confirmed action is itself a cancellation. */
  cancelLabel?: string
  busy?: boolean
  busyLabel?: string
  error?: string | null
  /** The confirmed action keeps nothing: error-toned glyph and a danger button, the way the delete modals read. */
  destructive?: boolean
  onConfirm?: () => void
  onClose: () => void
}) {
  const t = useTranslations('Common.actions')
  const layer = useOverlayRoot()

  const dialog = (
    <Dialog onClose={onClose} busy={busy} className="max-w-[480px]">
      <DialogHeader icon="triangle-exclamation-point" tone={destructive ? 'danger' : 'warning'}>
        {title}
      </DialogHeader>
      <DialogBody>
        <div className="font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-secondary)">{children}</div>
        {error ? (
          <div className="mt-[10px] font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)" role="alert">
            {error}
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <div className="flex-1" />
        <Button variant="ghost" disabled={busy} onClick={onClose}>
          {cancelLabel ?? t('cancel')}
        </Button>
        {onConfirm && (
          <Button variant={destructive ? 'danger' : 'primary'} disabled={busy} onClick={onConfirm}>
            {busy ? busyLabel : confirmLabel}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  )
  // Portals into the dialog it sits over, else to the body, out of a dock's or header's stacking context.
  return layer ? createPortal(dialog, layer) : dialog
}
