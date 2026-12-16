'use client'

import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { useCopy } from '@/lib/use-copy'

/** A button that copies `text` and shows a check for a moment; with `label` it is a text button, otherwise an icon button named by `ariaLabel`. */
export function CopyButton({
  text,
  label,
  copiedLabel,
  ariaLabel,
  title,
  className = 'iconbtn flex-none',
  icon = 'copy',
  iconSize = 14,
  iconColor,
  disabled = false,
  stopPropagation = false
}: {
  /** Empty or absent disables the button. */
  text: string | null | undefined
  label?: string
  copiedLabel?: string
  ariaLabel?: string
  /** The icon button's tooltip when it differs from its name. */
  title?: string
  className?: string
  /** null draws no icon. */
  icon?: string | null
  iconSize?: number
  iconColor?: string
  disabled?: boolean
  stopPropagation?: boolean
}) {
  const t = useTranslations('Common.actions')
  const { copied, copy } = useCopy()
  const done = copied !== null
  const doneLabel = copiedLabel ?? t('copied')
  const name = ariaLabel ?? t('copy')
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={disabled || !text}
        title={label ? undefined : done ? doneLabel : (title ?? name)}
        aria-label={label ? undefined : name}
        onClick={(event) => {
          if (stopPropagation) event.stopPropagation()
          if (text) void copy(text)
        }}
      >
        {icon && <Icon name={done ? 'check' : icon} size={iconSize} color={iconColor} />}
        {label && (done ? doneLabel : label)}
      </button>
      <span aria-live="polite" className="sr-only">
        {done ? doneLabel : ''}
      </span>
    </>
  )
}
