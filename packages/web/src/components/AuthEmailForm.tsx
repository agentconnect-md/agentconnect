'use client'

import { useId, type ReactNode } from 'react'
import { Button } from '@/components/ui'

/** The one-address form the sign-in pages share: a labeled field, the message under it, and the submit button. */
export default function AuthEmailForm({
  label,
  placeholder,
  value,
  onChange,
  busy,
  notice,
  submitLabel,
  onSubmit,
  children
}: {
  label: string
  placeholder: string
  value: string
  onChange: (value: string) => void
  busy: boolean
  /** The message under the field; `failed` marks the field invalid and announces it as an alert. */
  notice: { text: string; failed: boolean } | null
  submitLabel: string
  onSubmit: () => void
  /** Drawn between the message and the button. */
  children?: ReactNode
}) {
  const inputId = useId()
  const messageId = useId()
  const failed = notice?.failed === true

  return (
    <form
      noValidate
      className="mt-[26px]"
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      <label
        htmlFor={inputId}
        className="mb-[6px] block font-sans text-[13px] font-medium leading-normal text-(--text-primary)"
      >
        {label}
      </label>
      <input
        id={inputId}
        type="email"
        name="email"
        autoComplete="email"
        inputMode="email"
        value={value}
        // Read-only, not disabled, while the request runs: a disabled field would drop the focus a retry needs.
        readOnly={busy}
        placeholder={placeholder}
        aria-invalid={failed || undefined}
        aria-describedby={notice ? messageId : undefined}
        onChange={(event) => onChange(event.target.value)}
        className={`h-11 w-full rounded-md border bg-(--surface-card) px-3 font-sans text-[14px] font-normal leading-normal text-(--text-primary) outline-none placeholder:text-(--text-disabled) focus:shadow-(--focus-shadow) read-only:bg-(--surface-sunken) read-only:text-(--text-tertiary) ${
          failed ? 'border-(--status-error)' : 'border-(--border-strong)'
        }`}
      />
      {notice && (
        <div
          id={messageId}
          role={failed ? 'alert' : 'status'}
          className={
            failed
              ? 'mt-[7px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--status-error)'
              : 'mt-[7px] font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-secondary)'
          }
        >
          {notice.text}
        </div>
      )}
      {children}
      <Button type="submit" disabled={busy} className="mt-3 h-11 w-full rounded-md text-[14px]">
        {busy && (
          <span
            aria-hidden="true"
            className="h-[14px] w-[14px] flex-none animate-spin rounded-full border-2 border-white/45 border-t-white"
          />
        )}
        {submitLabel}
      </Button>
    </form>
  )
}
