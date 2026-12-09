'use client'

// The Share dialog's dropdowns (artifacts.md §6.4): a role or general access choice, then actions such as Transfer ownership and Remove.
import { useEffect, useId, useRef, type KeyboardEvent } from 'react'
import { Icon } from '@/components/ui'
import { AnchoredFlyout } from '@/components/ui/AnchoredFlyout'
import { Spinner } from '@/components/marks'

export interface ShareMenuChoice<T extends string> {
  value: T
  label: string
}

export interface ShareMenuAction {
  key: string
  label: string
  danger?: boolean
  onSelect: () => void
}

export function ShareMenu<T extends string>({
  label,
  value,
  choices,
  actions = [],
  busy = false,
  strong = false,
  align = 'end',
  width = 220,
  testId,
  onPick
}: {
  /** The menu's accessible name, such as "Role for Ben". */
  label: string
  value: T
  choices: ShareMenuChoice<T>[]
  actions?: ShareMenuAction[]
  busy?: boolean
  /** The general access tier reads as a heading; a role reads as quiet text. */
  strong?: boolean
  align?: 'start' | 'end'
  width?: number
  testId: string
  onPick: (value: T) => void
}) {
  const valueId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const current = choices.find((choice) => choice.value === value)
  return (
    <AnchoredFlyout
      ariaLabel={label}
      align={align}
      width={width}
      estimatedHeight={12 + (choices.length + actions.length) * 34 + (actions.length > 0 ? 9 : 0)}
      triggerClassName="flex min-w-0 flex-none items-center gap-2"
      trigger={({ open, menuId, toggle }) => (
        <>
          {busy ? <Spinner size={12} /> : null}
          <button
            ref={triggerRef}
            type="button"
            aria-label={`${label}: ${current?.label ?? value}`}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            // aria-disabled keeps focus here while a save runs, so it can come back after a pick.
            aria-disabled={busy}
            data-share-menu={testId}
            data-share-value={value}
            className={`inline-flex min-w-0 items-center gap-[6px] rounded-md border-0 bg-transparent px-2 py-[5px] font-sans leading-normal text-(--text-primary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none ${
              strong ? '-ml-2 text-[14px] font-semibold' : 'text-[13px] font-medium'
            } ${busy ? 'cursor-default opacity-60' : 'cursor-pointer hover:bg-(--surface-hover)'}`}
            onClick={() => {
              if (!busy) toggle()
            }}
            onKeyDown={(event) => {
              if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !open && !busy) {
                event.preventDefault()
                toggle()
              }
            }}
          >
            <span id={valueId} className="truncate">
              {current?.label ?? value}
            </span>
            <Icon
              name="chevron-down"
              size={14}
              color="var(--text-tertiary)"
              className={`flex-none transition-transform ${open ? 'rotate-180' : ''}`}
            />
          </button>
        </>
      )}
    >
      {({ close }) => (
        <ShareMenuItems
          choices={choices}
          actions={actions}
          value={value}
          onDismiss={() => close(true)}
          onPick={(next) => {
            // Back on the trigger before a pick can open a confirmation, which then hands focus back here.
            triggerRef.current?.focus()
            close()
            if (next !== value) onPick(next)
          }}
          onAction={(action) => {
            triggerRef.current?.focus()
            close()
            action.onSelect()
          }}
        />
      )}
    </AnchoredFlyout>
  )
}

/** The open menu: focuses the current choice, arrows move through every item, Tab closes it. */
function ShareMenuItems<T extends string>({
  choices,
  actions,
  value,
  onPick,
  onAction,
  onDismiss
}: {
  choices: ShareMenuChoice<T>[]
  actions: ShareMenuAction[]
  value: T
  onPick: (value: T) => void
  onAction: (action: ShareMenuAction) => void
  onDismiss: () => void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const items = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-share-menu-item]') ?? [])]
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const all = items()
      ;(all.find((b) => b.getAttribute('aria-checked') === 'true') ?? all[0])?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = items()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    const next =
      event.key === 'ArrowDown'
        ? (at + 1) % all.length
        : event.key === 'ArrowUp'
          ? (at - 1 + all.length) % all.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? all.length - 1
              : null
    if (next !== null) {
      event.preventDefault()
      all[next]?.focus()
    } else if (event.key === 'Tab') {
      event.preventDefault()
      onDismiss()
    }
  }
  return (
    <div ref={listRef} onKeyDown={onKeyDown}>
      {choices.map((choice) => {
        const on = choice.value === value
        return (
          <button
            key={choice.value}
            type="button"
            role="menuitemradio"
            aria-checked={on}
            tabIndex={-1}
            data-share-menu-item=""
            data-share-choice={choice.value}
            className={`fopt focus-visible:bg-(--surface-hover) focus-visible:outline-none ${on ? 'on' : ''}`}
            onClick={() => onPick(choice.value)}
          >
            <span className="flex w-4 flex-none items-center justify-center">
              {on ? <Icon name="check" size={15} color="var(--brand)" /> : null}
            </span>
            <span className="min-w-0 flex-1 truncate">{choice.label}</span>
          </button>
        )
      })}
      {actions.length > 0 ? <div role="separator" className="my-1 h-px bg-(--border-subtle)" /> : null}
      {actions.map((action) => (
        <button
          key={action.key}
          type="button"
          role="menuitem"
          tabIndex={-1}
          data-share-menu-item=""
          data-share-action={action.key}
          className={`fopt focus-visible:bg-(--surface-hover) focus-visible:outline-none ${
            action.danger ? 'text-(--status-error)' : ''
          }`}
          onClick={() => onAction(action)}
        >
          <span className="w-4 flex-none" />
          <span className="min-w-0 flex-1 truncate">{action.label}</span>
        </button>
      ))}
    </div>
  )
}
