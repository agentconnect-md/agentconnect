'use client'

import { createContext, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { FocusScope } from '@radix-ui/react-focus-scope'
import { useTranslations } from 'next-intl'
import { Icon } from './Icon'
import { Scrim } from './Scrim'

type DialogState = {
  node: HTMLElement | null
  titleId: string
  busy: boolean
  onClose: () => void
}

const DialogContext = createContext<DialogState | null>(null)

const OverlayRootContext = createContext<HTMLElement | null>(null)

// Each open dialog's openers, nearest first: a step that replaced another dialog inherits the opener that outlives both.
const openers = new WeakMap<HTMLElement, HTMLElement[]>()

/** Where a focus-taking overlay portals: the modal layer it sits in, whose focus trap or `inert` backdrop would cut it off from `document.body`. */
export function useOverlayRoot(): HTMLElement | null {
  const node = useContext(OverlayRootContext)
  return node ?? (typeof document === 'undefined' ? null : document.body)
}

/** Makes a modal layer that is not a `Dialog` the overlay root of its children. */
export const OverlayRoot = OverlayRootContext.Provider

/** A modal dialog: `.scrim` + `.modal`, focus trapped inside and handed back on close; Escape closes the topmost one unless `busy`. */
export function Dialog({
  onClose,
  busy = false,
  dismissOnBackdrop = false,
  onEscape,
  bare = false,
  className,
  scrimClassName,
  ariaLabel,
  children,
  ...rest
}: {
  onClose: () => void
  /** What Escape does where that is not `onClose`: a drawer steps back from a detail first. */
  onEscape?: () => void
  /** Swallows Escape and disables the header's close button while a request is under way. */
  busy?: boolean
  /** Close on a backdrop click; off by default because it discards form state. */
  dismissOnBackdrop?: boolean
  /** Drops the `.modal` card, for a layer that draws its own panel: a drawer. */
  bare?: boolean
  className?: string
  scrimClassName?: string
  /** Names a dialog that has no `DialogHeader`. */
  ariaLabel?: string
  /** The id of a hand-written title, for a dialog whose head is not a `DialogHeader`. */
  'aria-labelledby'?: string
  [data: `data-${string}`]: string | undefined
  children: ReactNode
}) {
  const titleId = useId()
  const [node, setNode] = useState<HTMLElement | null>(null)
  // Read during the first render: a child's `autoFocus` takes focus at commit, before FocusScope can record who had it.
  const [opener] = useState(() => {
    const held = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
    const host = held?.closest<HTMLElement>('[role="dialog"]')
    // A menu item that opens a dialog is gone by the time it closes; its menu's trigger stands in.
    const menu = held?.closest<HTMLElement>('[role="menu"][id]')
    const trigger = menu ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menu.id)}"]`) : null
    // `body` means nothing held focus: handing it "back" would only take it from whoever the caller focuses on close.
    return held && held !== document.body
      ? [held, ...(trigger ? [trigger] : []), ...((host && openers.get(host)) ?? [])]
      : []
  })
  const state = useMemo(() => ({ node, titleId, busy, onClose }), [node, titleId, busy, onClose])
  useEffect(() => {
    if (node) openers.set(node, opener)
  }, [node, opener])
  // FocusScope pulls stray focus back to the last element it saw focused, and an `autoFocus` child took focus before it was listening.
  useEffect(() => {
    const held = document.activeElement
    if (held && node?.contains(held)) held.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  }, [node])

  return (
    <Scrim
      className={scrimClassName}
      onEscape={busy ? undefined : (onEscape ?? onClose)}
      // Only a click on the backdrop itself: a keyboard-activated button inside bubbles a click with no press for Scrim to see.
      onClick={dismissOnBackdrop && !busy ? (event) => event.target === event.currentTarget && onClose() : undefined}
    >
      <FocusScope
        asChild
        trapped
        loop
        // A child's own `autoFocus` already holds focus by now; otherwise land on the dialog, never on its first (often destructive) button.
        onMountAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
        onUnmountAutoFocus={(event) => {
          event.preventDefault()
          opener.find((element) => element.isConnected)?.focus()
        }}
      >
        <div
          ref={setNode}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabel ? undefined : titleId}
          {...rest}
          className={`${bare ? '' : 'modal '}outline-none ${className ?? ''}`}
        >
          <DialogContext.Provider value={state}>
            <OverlayRootContext.Provider value={node}>{children}</OverlayRootContext.Provider>
          </DialogContext.Provider>
        </div>
      </FocusScope>
    </Scrim>
  )
}

const TONE = {
  brand: { tile: 'bg-(--brand-soft)', color: 'var(--brand)' },
  neutral: { tile: 'border border-(--border-subtle) bg-(--surface-sunken)', color: 'var(--brand)' },
  warning: { tile: 'bg-(--status-paused-soft)', color: 'var(--amber-500)' },
  danger: { tile: 'bg-(--status-error-soft)', color: 'var(--status-error)' }
} as const

/** The dialog's title row: an optional toned icon tile, the title that names the dialog, and its close button. */
export function DialogHeader({
  icon,
  tone = 'warning',
  leading,
  subtitle,
  actions,
  busy,
  onClose,
  children
}: {
  icon?: string
  tone?: keyof typeof TONE
  /** Stands where the icon tile would: an avatar, a brand mark, an icon picker. */
  leading?: ReactNode
  /** One muted line under the title; it is not part of the dialog's name. */
  subtitle?: ReactNode
  /** Sits before the close button: a docs link. */
  actions?: ReactNode
  /** Disables the close button for content whose host dialog is not told it is busy. */
  busy?: boolean
  /** What the close button does where that is not the dialog's own `onClose`. */
  onClose?: () => void
  children: ReactNode
}) {
  const t = useTranslations('Common.actions')
  const dialog = useContext(DialogContext)
  return (
    <div className="modalhead">
      {icon ? (
        <span
          className={`flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] ${TONE[tone].tile}`}
        >
          <Icon name={icon} size={16} color={TONE[tone].color} />
        </span>
      ) : (
        leading
      )}
      <div className="min-w-0 flex-1">
        <div id={dialog?.titleId} className="font-sans text-[16px] font-semibold leading-normal">
          {children}
        </div>
        {subtitle ? (
          <div className="mt-[1px] truncate font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
            {subtitle}
          </div>
        ) : null}
      </div>
      {actions}
      <button
        type="button"
        className="iconbtn"
        aria-label={t('close')}
        disabled={busy || dialog?.busy}
        onClick={onClose ?? dialog?.onClose}
      >
        <Icon name="x" size={16} />
      </button>
    </div>
  )
}

export function DialogBody({ children }: { children: ReactNode }) {
  return <div className="modalbody">{children}</div>
}

export function DialogFooter({ children }: { children: ReactNode }) {
  return <div className="modalfoot">{children}</div>
}
