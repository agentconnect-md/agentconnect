'use client'

import type { CSSProperties, ReactNode } from 'react'

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
type ButtonSize = 'lg' | 'md' | 'sm' | 'xs'
type DataAttributes = { [key: `data-${string}`]: string | undefined }

export function Button({
  variant = 'primary',
  size = 'md',
  children,
  onClick,
  type = 'button',
  disabled = false,
  style,
  className,
  title,
  ariaLabel,
  ariaPressed,
  ariaExpanded,
  ariaHasPopup,
  ariaControls,
  ...data
}: {
  variant?: ButtonVariant
  size?: ButtonSize
  children: ReactNode
  onClick?: () => void
  type?: 'button' | 'submit'
  disabled?: boolean
  style?: CSSProperties
  className?: string
  title?: string
  ariaLabel?: string
  ariaPressed?: boolean
  ariaExpanded?: boolean
  ariaHasPopup?: 'menu' | 'listbox' | 'tree' | 'grid' | 'dialog'
  ariaControls?: string
} & DataAttributes) {
  const sizeCls = size === 'lg' ? ' lg' : size === 'sm' ? ' sm' : size === 'xs' ? ' xs' : ''
  return (
    <button
      {...data}
      title={title}
      type={type}
      disabled={disabled}
      className={`dsbtn${sizeCls} dsbtn-${variant}${className ? ` ${className}` : ''}`}
      onClick={onClick}
      style={style}
      aria-label={ariaLabel}
      aria-pressed={ariaPressed}
      aria-expanded={ariaExpanded}
      aria-haspopup={ariaHasPopup}
      aria-controls={ariaControls}
    >
      {children}
    </button>
  )
}
