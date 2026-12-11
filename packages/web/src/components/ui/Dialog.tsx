'use client'

import { createContext, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { FocusScope } from '@radix-ui/react-focus-scope'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Scrim } from '@/components/console/Scrim'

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

// The title inside a hand-written head: the first element holding text of its own, past the buttons, the `flex-none` tile or avatar, and any subtitle.
function headTitle(element: Element | null): Element | null {
  const ownText = Array.from(element?.childNodes ?? []).some(
    (child) => child.nodeType === 3 && child.textContent?.trim()
  )
  if (!element || ownText) return element
  const parts = Array.from(element.children).filter((part) => part.tagName !== 'BUTTON' && part.textContent?.trim())
  const block = parts.find((part) => part.classList.contains('flex-1'))
  return headTitle(block ?? parts.find((part) => !part.classList.contains('flex-none')) ?? null)
}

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
  className,
  ariaLabel,
  children,
  ...rest
}: {
  onClose: () => void
  /** Swallows Escape and disables the header's close button while a request is under way. */
  busy?: boolean
  /** Close on a backdrop click; off by default because it discards form state. */
  dismissOnBackdrop?: boolean
  className?: string
  /** Names a dialog that has no `DialogHeader`. */
  ariaLabel?: string
  /** The id of a hand-written title, for a dialog that has no `DialogHeader` yet. */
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
    return held ? [held, ...((host && openers.get(host)) ?? [])] : []
  })
  const state = useMemo(() => ({ node, titleId, busy, onClose }), [node, titleId, busy, onClose])
  const named = Boolean(ariaLabel || rest['aria-labelledby'])
  useEffect(() => {
    if (node) openers.set(node, opener)
  }, [node, opener])
  // A hand-written `.modalhead` names the dialog too: its title takes the id `aria-labelledby` points at.
  useEffect(() => {
    if (!node || named) return
    const name = () => {
      if (document.getElementById(titleId)) return
      const title = headTitle(node.querySelector('.modalhead'))
      if (title && !title.id) title.id = titleId
    }
    name()
    const observer = new MutationObserver(name)
    observer.observe(node, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [node, named, titleId])
  // FocusScope pulls stray focus back to the last element it saw focused, and an `autoFocus` child took focus before it was listening.
  useEffect(() => {
    const held = document.activeElement
    if (held && node?.contains(held)) held.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  }, [node])

  return (
    <Scrim
      onEscape={busy ? undefined : onClose}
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
          className={`modal outline-none ${className ?? ''}`}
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
  onClose,
  children
}: {
  icon?: string
  tone?: keyof typeof TONE
  /** Stands where the icon tile would: an avatar, a brand mark, an icon picker. */
  leading?: ReactNode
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
      <span id={dialog?.titleId} className="min-w-0 flex-1 font-sans text-[16px] font-semibold leading-normal">
        {children}
      </span>
      <button
        type="button"
        className="iconbtn"
        aria-label={t('close')}
        disabled={dialog?.busy}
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
