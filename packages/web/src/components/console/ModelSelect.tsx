import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Select } from '@/components/ui/Select'
import { modelLabel } from '@/lib/data'

export interface ModelSelectOption {
  /** The advertised model id: what the agent stores, so it is the row's label verbatim (runtime-model-catalog.md §7). */
  value: string
  /** The runtime's display name when it differs from the id: right-aligned meta that gives way when the row is tight. */
  name?: string
  /** The runtime's model blurb — the row's hover text. */
  description?: string
  /** Stored on the agent but no longer advertised: still selectable, marked in the row. */
  unavailable?: boolean
}

/** The model field's picker: a custom list, because a native `<select>` has no room for what the catalog knows about a model. */
export function ModelSelect({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = '—',
  disabledHint
}: {
  value: string
  options: readonly ModelSelectOption[]
  onChange: (value: string) => void
  ariaLabel?: string
  /** Shown when the runtime advertises no models at all. */
  placeholder?: string
  disabledHint?: string
}) {
  const t = useTranslations('Agents.dialog.modelSelect')
  const label = ariaLabel ?? t('model')
  const selected = options.find((option) => option.value === value)
  const empty = options.length === 0
  return (
    <Select
      ariaLabel={label}
      value={value}
      options={options.map((option) => ({ ...option, label: modelLabel(option.value), title: option.description }))}
      onChange={onChange}
      disabled={empty}
      // Model is the last field of its row, so a menu wider than the trigger grows inward from the right edge.
      align="end"
      width={320}
      matchTriggerWidth
      triggerClassName="flex w-full"
      menuClassName="p-2 shadow-(--shadow-xl)"
      optionClassName="min-h-10 gap-3 rounded-md px-2 py-[6px] text-[13px]"
      trigger={(props, open) => (
        <button
          {...props}
          className={`inp relative w-full text-left outline-none transition-[background-color,border-color,box-shadow] ${
            empty
              ? 'cursor-not-allowed'
              : open
                ? 'cursor-pointer border-(--border-strong) shadow-(--focus-shadow)'
                : 'cursor-pointer hover:border-(--border-strong) hover:bg-(--surface-hover)'
          }`}
          aria-label={label}
          title={empty ? disabledHint : selected?.description}
        >
          <span className="inline-flex min-w-0 items-center gap-2">
            {empty ? (
              <span className="truncate text-(--text-tertiary)">{placeholder}</span>
            ) : (
              <span className="truncate">{modelLabel(selected?.value ?? value)}</span>
            )}
          </span>
          <Icon
            name="chevron-down"
            size={15}
            color="var(--text-tertiary)"
            className={`flex-none transition-transform ${open ? 'rotate-180' : ''}`}
          />
        </button>
      )}
      renderOption={(option, isSelected) => (
        <>
          <span className="min-w-0 flex-1 truncate">{option.label}</span>
          {option.unavailable ? (
            <span className="flex-none font-sans text-[11px] font-medium leading-normal text-(--status-paused)">
              {t('unavailable')}
            </span>
          ) : (
            option.name && (
              <span
                className={`min-w-0 truncate font-sans text-[11.5px] font-normal leading-normal ${
                  isSelected ? 'text-(--brand-soft-text) opacity-80' : 'text-(--text-tertiary)'
                }`}
              >
                {option.name}
              </span>
            )
          )}
          {isSelected && <Icon name="check" size={16} color="var(--brand)" className="flex-none" />}
        </>
      )}
    />
  )
}
