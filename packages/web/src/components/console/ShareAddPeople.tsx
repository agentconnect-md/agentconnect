'use client'

// The member-only "Add people" field the session and agent Share dialogs draw.
import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { useCombobox } from '@/components/ui/useCombobox'
import { Spinner } from '@/components/marks'
import { ShareAvatar } from '@/components/console/VisibilityField'
import { memberDisplayName, type MemberDto } from '@/lib/api'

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
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const options = candidates.filter(
    (m) => !q || memberDisplayName(m).toLowerCase().includes(q) || (m.email ?? '').toLowerCase().includes(q)
  )
  const box = useCombobox({
    options,
    keyOf: (m) => m.userId,
    disabled,
    onPick: (m) => {
      setQuery('')
      onPick(m)
    }
  })

  return (
    <div className="flex flex-col gap-1">
      <div className="inp gap-2">
        <Icon name="user-plus" size={15} color="var(--text-tertiary)" className="flex-none" />
        <input
          type="text"
          {...box.inputProps}
          aria-label={label}
          aria-busy={adding}
          placeholder={label}
          value={query}
          className="min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-[13px] font-normal leading-normal text-(--text-primary) outline-none placeholder:text-(--text-tertiary)"
          onChange={(event) => {
            setQuery(event.target.value)
            box.queryChanged()
          }}
        />
        {adding ? <Spinner size={13} /> : null}
      </div>
      <ul
        {...box.listProps}
        aria-label={label}
        hidden={!box.open}
        className="m-0 max-h-[220px] list-none overflow-auto rounded-md border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-xs)"
      >
        {box.open
          ? options.map((m) => {
              const on = m === box.active
              return (
                <li
                  key={m.userId}
                  {...box.optionProps(m)}
                  className={`flex cursor-pointer items-center gap-[10px] rounded-md px-2 py-[6px] ${
                    on ? 'bg-(--surface-hover)' : 'hover:bg-(--surface-hover)'
                  }`}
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
