'use client'

// A title its viewer may rename in place: the pencil (or the title) opens an input; Enter or leaving it saves, Escape cancels.
import { useRef, useState, type ElementType } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { isImeKey } from '@/lib/ime'

/** How a page lets its viewer rename what it shows; absent when the viewer may not. */
export interface TitleRename {
  /** Saves a trimmed title, or `''` to clear it when `allowEmpty`; a rejection keeps the input open with `refusal`'s message. */
  onSave: (next: string) => Promise<void>
  maxLength: number
  /** Whether an empty title is saved (clearing a manual title) rather than read as a cancel. */
  allowEmpty?: boolean
  refusal?: (error: unknown) => string
}

// The session and artifact header title.
export const HEADER_TITLE =
  'm-0 min-w-0 truncate font-sans text-[17px] font-semibold leading-normal tracking-[-.01em] text-(--text-primary)'
const HEADER_INPUT =
  '-my-[3.5px] w-[360px] min-w-0 max-w-full rounded-[6px] border-[1.5px] bg-(--surface-card) px-[6px] py-px font-sans text-[17px] font-semibold leading-normal tracking-[-.01em] text-(--text-primary) shadow-(--focus-shadow) outline-none'
// Shown on hover or focus where there is a pointer, always on a phone, where nothing hovers.
const PENCIL =
  'flex h-[26px] w-[26px] flex-none items-center justify-center rounded-[6px] text-(--text-tertiary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none desktop:opacity-0 desktop:group-hover/title:opacity-100 desktop:focus-visible:opacity-100'

export function EditableTitle({
  value,
  rename,
  as: Tag = 'h1',
  className = 'min-w-0',
  titleClassName = HEADER_TITLE,
  inputClassName = HEADER_INPUT,
  hint
}: {
  value: string
  rename?: TitleRename
  as?: ElementType
  /** The row holding the title and its pencil; it carries the row's minimum width, `min-w-0` unless given. */
  className?: string
  titleClassName?: string
  inputClassName?: string
  /** The title text's hover text in place of the value itself, such as the name a remark replaces. */
  hint?: string
}) {
  const t = useTranslations('Common.editableTitle')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Escape unmounts the input, and a blur fired on the way out must not save.
  const cancelled = useRef(false)

  const begin = () => {
    cancelled.current = false
    setDraft(value)
    setError(null)
    setEditing(true)
  }
  const cancel = () => {
    cancelled.current = true
    setEditing(false)
    setError(null)
  }
  const save = async () => {
    if (!rename || cancelled.current || saving) return
    const next = draft.trim()
    if (next === value || (!next && !rename.allowEmpty)) {
      setEditing(false)
      return
    }
    setSaving(true)
    try {
      await rename.onSave(next)
      setEditing(false)
    } catch (e) {
      setError(rename.refusal ? rename.refusal(e) : t('failed'))
    } finally {
      setSaving(false)
    }
  }

  if (editing && rename)
    return (
      <div className={`flex items-center ${className}`} data-editable-title="editing">
        <input
          autoFocus
          value={draft}
          readOnly={saving}
          maxLength={rename.maxLength}
          spellCheck={false}
          aria-label={t('rename')}
          aria-invalid={error ? true : undefined}
          title={error ?? undefined}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            setDraft(e.target.value)
            setError(null)
          }}
          // A failed save leaves the input; leaving it again gives up rather than retrying.
          onBlur={() => (error ? cancel() : void save())}
          onKeyDown={(e) => {
            if (isImeKey(e)) return
            if (e.key === 'Enter') {
              e.preventDefault()
              void save()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              cancel()
            }
          }}
          className={`${inputClassName} ${error ? 'border-(--status-error)' : 'border-(--border-focus)'}`}
        />
        {error ? (
          <span role="alert" className="sr-only">
            {error}
          </span>
        ) : null}
      </div>
    )

  return (
    <div className={`group/title flex items-center gap-1 ${className}`} data-editable-title="">
      <Tag
        title={hint ?? value}
        className={`${titleClassName}${rename ? ' cursor-text' : ''}`}
        onClick={rename ? begin : undefined}
      >
        {value}
      </Tag>
      {rename ? (
        <button type="button" className={PENCIL} title={t('rename')} aria-label={t('rename')} onClick={begin}>
          <Icon name="pencil" size={14} />
        </button>
      ) : null}
    </div>
  )
}
