'use client'

import type { ReactNode } from 'react'
import { useIsMobile } from '@/lib/use-is-mobile'
import { Dialog } from './Dialog'

/** A phone's bottom sheet on `Dialog`: backdrop, focus trap, Escape, the grab handle and the home row. Renders nothing at desktop width. */
export function BottomSheet({
  onClose,
  ariaLabel,
  className,
  children,
  ...data
}: {
  onClose: () => void
  ariaLabel: string
  className?: string
  [data: `data-${string}`]: string | undefined
  children: ReactNode
}) {
  // Not `desktop:hidden`: a hidden dialog would still trap focus.
  if (!useIsMobile()) return null
  return (
    <Dialog
      bare
      dismissOnBackdrop
      onClose={onClose}
      ariaLabel={ariaLabel}
      scrimClassName="backdrop-blur-[2px]"
      className={className ? `msheet ${className}` : 'msheet'}
      {...data}
    >
      <div className="msheet-handle" />
      {children}
      <div className="msheet-home">
        <span className="home-pill" />
      </div>
    </Dialog>
  )
}
