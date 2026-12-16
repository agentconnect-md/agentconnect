'use client'

import { useId, type ReactNode } from 'react'

/** What a field hands its control: the id its label names and the ids of the hint and error that describe it. */
export interface FieldControl {
  id: string
  'aria-describedby': string | undefined
  'aria-invalid': true | undefined
}

/** A form field: the label names only the control; hint and error describe it; a non-function child gets a plain caption. */
export function Field({
  label,
  hint,
  error,
  id,
  className,
  children
}: {
  label: ReactNode
  hint?: ReactNode
  /** Shown under the hint and marks the control invalid. */
  error?: ReactNode
  /** The control's id when something else must point at it. */
  id?: string
  className?: string
  /** A render function for one control; anything else (a button or radio group) is captioned by a span. */
  children: ReactNode | ((control: FieldControl) => ReactNode)
}) {
  const auto = useId()
  const controlId = id ?? auto
  const hintId = hint ? `${controlId}-hint` : undefined
  const errorId = error ? `${controlId}-error` : undefined
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined
  const render = typeof children === 'function' ? children : null
  return (
    <div className={className ? `fld ${className}` : 'fld'}>
      {render ? (
        <label className="fldlbl" htmlFor={controlId}>
          {label}
        </label>
      ) : (
        <span className="fldlbl">{label}</span>
      )}
      {render
        ? render({ id: controlId, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })
        : (children as ReactNode)}
      {hint && (
        <span id={hintId} className="font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
          {hint}
        </span>
      )}
      {error && (
        <span id={errorId} className="font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)">
          {error}
        </span>
      )}
    </div>
  )
}
