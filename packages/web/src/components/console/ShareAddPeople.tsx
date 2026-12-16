'use client'

// The member-only "Add people" field the session and agent Share dialogs draw.
import { useId, useState, type KeyboardEvent } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { ShareAvatar } from '@/components/console/VisibilityField'
import { memberDisplayName, type MemberDto } from '@/lib/api'
import { isImeKey } from '@/lib/ime'

/** An "Add people" field: typing filters who may be added, and picking one adds them. */
export function ShareAddPeople({
  label,
  candidates,
  accountIds,
  disabled,
  adding,
  onPick
}: {
  label: string
  candidates: MemberDto[]
  accountIds: ReadonlySet<string>
  disabled: boolean
  adding: boolean
  onPick: (member: MemberDto) => void
}) {
  const tc = useTranslations('Common.visibility')
  const listId = useId()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const q = query.trim().toLowerCase()
  const options = candidates.filter(
    (m) => !q || memberDisplayName(m).toLowerCase().includes(q) || (m.email ?? '').toLowerCase().includes(q)
  )
  const shown = open && !disabled && options.length > 0
  const activeOption = shown ? options[Math.min(activeIndex, options.length - 1)] : undefined
  const optionId = (m: MemberDto) => `${listId}-${m.userId}`

  const pick = (m: MemberDto) => {
    setQuery('')
    setOpen(false)
    setActiveIndex(0)
    onPick(m)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(event)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!shown) {
        setOpen(true)
        setActiveIndex(0)
        return
      }
      const index = Math.min(activeIndex, options.length - 1)
      setActiveIndex(
        event.key === 'ArrowDown' ? (index + 1) % options.length : (index - 1 + options.length) % options.length
      )
    } else if (event.key === 'Enter' && activeOption) {
      event.preventDefault()
      pick(activeOption)
    } else if (event.key === 'Escape' && shown) {
      // Close the suggestions, not the dialog.
      event.preventDefault()
      setOpen(false)
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="inp gap-2">
        <Icon name="user-plus" size={15} color="var(--text-tertiary)" className="flex-none" />
        <input
          type="text"
          role="combobox"
          aria-label={label}
          aria-autocomplete="list"
          aria-expanded={shown}
          aria-controls={listId}
          aria-activedescendant={activeOption ? optionId(activeOption) : undefined}
          aria-busy={adding}
          placeholder={label}
          value={query}
          autoComplete="off"
          className="min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-[13px] font-normal leading-normal text-(--text-primary) outline-none placeholder:text-(--text-tertiary)"
          onChange={(event) => {
            setQuery(event.target.value)
            setOpen(true)
            setActiveIndex(0)
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
        {adding ? <Spinner size={13} /> : null}
      </div>
      <ul
        id={listId}
        role="listbox"
        aria-label={label}
        hidden={!shown}
        className="m-0 max-h-[220px] list-none overflow-auto rounded-md border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-xs)"
      >
        {shown
          ? options.map((m) => {
              const on = m === activeOption
              return (
                <li
                  key={m.userId}
                  id={optionId(m)}
                  role="option"
                  aria-selected={on}
                  className={`flex cursor-pointer items-center gap-[10px] rounded-md px-2 py-[6px] ${
                    on ? 'bg-(--surface-hover)' : 'hover:bg-(--surface-hover)'
                  }`}
                  // Keep focus in the field so the pick lands before blur closes the list.
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(options.indexOf(m))}
                  onClick={() => pick(m)}
                >
                  <ShareAvatar member={m} account={accountIds.has(m.userId)} size={26} fontSize={10} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-sans text-[12.5px] font-medium leading-normal text-(--text-primary)">
                      {memberDisplayName(m)}
                    </span>
                    <span className="truncate font-sans text-[11px] leading-normal text-(--text-tertiary)">
                      {m.email ?? (accountIds.has(m.userId) ? tc('serviceAccount') : m.role)}
                    </span>
                  </span>
                </li>
              )
            })
          : null}
      </ul>
    </div>
  )
}
