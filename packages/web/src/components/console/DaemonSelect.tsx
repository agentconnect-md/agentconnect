import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Select } from '@/components/ui/Select'
import { placementIcon, type PlacementIconKind } from '@/lib/data'

/** What a placement option names (daemon-groups.md §2): the install-wide pool, one of the org's groups, or a single machine. */
export type PlacementOptionKind = PlacementIconKind

export interface DaemonSelectOption {
  value: string
  label: string
  /** Compact right-aligned meta ("2 daemons", "offline"); anything longer than one line belongs in `title`. */
  meta?: string
  /** The full reason, as a tooltip — where a disabled option explains itself without a second line. */
  title?: string
  kind?: PlacementOptionKind
  disabled?: boolean
  /** Icon override — an action row ("Add daemon") names itself, not a placement kind. */
  icon?: string
}

/** A set target is drawn as a target, never as the member that happens to answer for it. */
const isSet = (option: Pick<DaemonSelectOption, 'kind'>): boolean => option.kind === 'pool' || option.kind === 'group'
const iconFor = (option: DaemonSelectOption): string =>
  option.icon ?? (option.kind || option.value ? placementIcon(option.kind ?? 'daemon') : 'server-off')

// A pool, a group and a daemon may share an id, so the list keys each option by its kind as well.
const keyOf = (option: DaemonSelectOption): string => `${option.kind ?? 'daemon'}:${option.value}`

export function DaemonSelect({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder,
  disabled = false
}: {
  value: string
  options: readonly DaemonSelectOption[]
  onChange: (value: string) => void
  ariaLabel?: string
  placeholder?: string
  /** Shows the current value but refuses to open, as when another pending change must be saved first. */
  disabled?: boolean
}) {
  const t = useTranslations('Agents.dialog.daemonSelect')
  const label = ariaLabel ?? t('runsOn')
  const selected = options.find((option) => option.value === value)
  const rows = options.map((option) => ({ ...option, value: keyOf(option), option }))
  return (
    <Select
      ariaLabel={label}
      value={selected ? keyOf(selected) : ''}
      options={rows}
      onChange={(key) => onChange(rows.find((row) => row.value === key)!.option.value)}
      disabled={disabled || options.length === 0}
      width={210}
      matchTriggerWidth
      triggerClassName="flex w-full"
      optionClassName={(row, isSelected) => (row.disabled ? 'text-(--text-disabled)' : isSelected ? 'on' : '')}
      trigger={(props, open) => (
        <button
          {...props}
          className={`inp relative w-full text-left outline-none transition-[background-color,border-color,box-shadow] ${
            open
              ? 'cursor-pointer border-(--border-strong) shadow-(--focus-shadow)'
              : disabled
                ? 'cursor-default opacity-60'
                : 'cursor-pointer hover:border-(--border-strong) hover:bg-(--surface-hover)'
          }`}
          aria-label={label}
        >
          <span className={`inline-flex min-w-0 items-center gap-2 ${selected ? '' : 'text-(--text-tertiary)'}`}>
            {selected && (
              <Icon
                name={iconFor(selected)}
                size={15}
                color={isSet(selected) ? 'var(--brand)' : 'var(--text-tertiary)'}
                className="flex-none"
              />
            )}
            <span className="truncate">{selected?.label ?? placeholder ?? t('noDaemonsConnected')}</span>
          </span>
          <Icon
            name="chevron-down"
            size={15}
            color="var(--text-tertiary)"
            className={`flex-none transition-transform ${open ? 'rotate-180' : ''}`}
          />
        </button>
      )}
      renderOption={({ option }, isSelected) => (
        <>
          <span
            className="flex flex-none"
            data-pool={option.kind === 'pool' || undefined}
            data-group={option.kind === 'group' || undefined}
          >
            <Icon name={iconFor(option)} size={16} color={isSet(option) ? 'var(--brand)' : 'var(--text-tertiary)'} />
          </span>
          <span className="min-w-0 flex-1 truncate">{option.label}</span>
          {option.meta && <span className="mono flex-none text-[11.5px] text-(--text-tertiary)">{option.meta}</span>}
          <span className="flex w-4 flex-none items-center justify-center">
            {isSelected && <Icon name="check" size={15} color="var(--brand)" />}
          </span>
        </>
      )}
    />
  )
}
