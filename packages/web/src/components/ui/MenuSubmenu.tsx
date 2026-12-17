'use client'

import { Icon } from './Icon'
import { MenuRadioGroup, MenuRadioItem, MenuSub } from './DropdownMenu'

export interface MenuSubmenuOption<T extends string> {
  value: T
  label: string
}

/** A `.dmi` row of a `DropdownMenu` that opens a single-choice list beside it; choosing closes the whole menu. */
export function MenuSubmenu<T extends string>({
  icon,
  label,
  options,
  value,
  disabled,
  onSelect
}: {
  icon: string
  label: string
  options: readonly MenuSubmenuOption<T>[]
  value: T
  disabled?: boolean
  onSelect: (value: T) => void
}) {
  return (
    <MenuSub
      ariaLabel={label}
      disabled={disabled}
      contentClassName="w-[200px] rounded-[9px] border border-(--border-default) bg-(--surface-card) p-[5px] shadow-(--shadow-lg)"
      label={
        <>
          <Icon name={icon} size={15} color="var(--text-tertiary)" />
          <span className="flex-1">{label}</span>
          <Icon name="chevron-right" size={15} color="var(--text-tertiary)" />
        </>
      }
    >
      <MenuRadioGroup value={value} onValueChange={(next) => onSelect(next as T)}>
        {options.map((option) => (
          <MenuRadioItem key={option.value} value={option.value} disabled={disabled} className="dmi justify-between">
            {option.label}
            {option.value === value && <Icon name="check" size={15} color="var(--brand)" />}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </MenuSub>
  )
}
