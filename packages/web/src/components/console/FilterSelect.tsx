// The desktop filter bar's single-select dropdown, with type-to-filter, shared by Sessions and Artifacts.
import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Select, type SelectTriggerProps } from '@/components/ui/Select'

export type FilterOption = {
  v: string
  label: string
  face?: ReactNode
  /** A trailing mark before the check, such as a channel's or person's source platform. */
  rightFace?: ReactNode
  /** The mobile pill's one mark, when it differs from `face`. */
  pillFace?: ReactNode
}
export type FilterGroup = { label: string; options: FilterOption[] }

/** One option row: leading face, label, an optional trailing mark, and a check on the selected one. */
export function FilterOpt({
  option,
  selected,
  mono,
  locked,
  onPick
}: {
  option: FilterOption
  selected: boolean
  mono?: boolean
  /** Ticked and the only one left, so a multi-select cannot drop it. */
  locked?: boolean
  onPick: () => void
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      aria-disabled={locked || undefined}
      className="fopt"
      data-option={option.v}
      onClick={onPick}
    >
      <FilterOptBody option={option} selected={selected} mono={mono} />
    </button>
  )
}

function FilterOptBody({ option, selected, mono }: { option: FilterOption; selected: boolean; mono?: boolean }) {
  return (
    <>
      <span className="flex h-5 w-5 flex-none items-center justify-center">{option.face}</span>
      <span className={`min-w-0 flex-1 truncate ${mono ? 'font-mono' : ''}`}>{option.label}</span>
      {option.rightFace && (
        <span className="flex h-4 w-4 flex-none items-center justify-center opacity-85">{option.rightFace}</span>
      )}
      {selected && <Icon name="check" size={14} color="var(--brand)" className="flex-none" />}
    </>
  )
}

/** A button showing the selection's face and label, and a menu of options (optionally grouped), searchable by default. */
export function FilterSelect({
  value,
  onChange,
  options,
  groups,
  mono,
  placeholder,
  ariaLabel,
  testId,
  searchable = true,
  trigger
}: {
  value: string
  onChange: (v: string) => void
  options: FilterOption[]
  /** A group without a label sits under a divider instead of a header. */
  groups?: FilterGroup[]
  mono?: boolean
  placeholder?: string
  ariaLabel: string
  testId?: string
  /** A short list leaves the search box out. */
  searchable?: boolean
  /** Draws the trigger in place of the bordered button, such as a breadcrumb's. */
  trigger?: (props: SelectTriggerProps, open: boolean, selected: FilterOption | undefined) => ReactNode
}) {
  const t = useTranslations('Common.filterMenu')
  const all = [
    ...options.map((option) => ({ ...option, value: option.v })),
    ...(groups ?? []).flatMap((group, index) => group.options.map((o) => ({ ...o, value: o.v, group: String(index) })))
  ]
  const selected = all.find((o) => o.v === value) ?? all[0]
  return (
    <Select
      ariaLabel={ariaLabel}
      value={value}
      options={all}
      onChange={onChange}
      searchable={searchable}
      searchPlaceholder={placeholder}
      emptyText={t('noMatches')}
      triggerClassName={trigger ? 'flex min-w-0 items-center' : 'inline-flex'}
      groupHeader={(group) =>
        groups?.[Number(group)]?.label ? (
          <div className="fhdr">{groups[Number(group)]!.label}</div>
        ) : (
          <div className="my-1 border-t border-(--border-subtle)" />
        )
      }
      trigger={(props, open) =>
        trigger ? (
          trigger(props, open, selected)
        ) : (
          <button {...props} className={open ? 'selbtn on' : 'selbtn'} data-filter={testId}>
            <span className="flex h-[18px] w-[18px] flex-none items-center justify-center">{selected?.face}</span>
            <span className={`lbl ${mono ? 'font-mono' : ''}`}>{selected?.label}</span>
          </button>
        )
      }
      renderOption={(option, isSelected) => <FilterOptBody option={option} selected={isSelected} mono={mono} />}
    />
  )
}
