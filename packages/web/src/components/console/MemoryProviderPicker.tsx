'use client'

import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import { useTranslations } from 'next-intl'
import { MEMORY_PROVIDER_OPTIONS, type MemoryProviderChoice } from '@/components/console/memory-settings'

export function MemoryProviderPicker({
  value,
  onChange,
  disabled = false,
  allowed
}: {
  value: MemoryProviderChoice
  onChange: (value: MemoryProviderChoice) => void
  disabled?: boolean
  /** The only choices that can be picked; every other one stays visible but disabled. */
  allowed?: readonly MemoryProviderChoice[]
}) {
  const t = useTranslations('Agents.dialog.memory.provider')
  const storageOptions = MEMORY_PROVIDER_OPTIONS.filter((option) => !option.separated)
  const offOption = MEMORY_PROVIDER_OPTIONS.find((option) => option.separated)!

  const button = (option: (typeof MEMORY_PROVIDER_OPTIONS)[number]) => (
    <RadioItem
      value={option.value}
      key={option.value}
      disabled={disabled || (allowed !== undefined && !allowed.includes(option.value))}
      data-memory-provider={option.value}
      className={value === option.value ? 'pill on px-2 py-1 text-[12px]' : 'pill px-2 py-1 text-[12px]'}
      onClick={() => onChange(option.value)}
    >
      {t(option.value)}
    </RadioItem>
  )

  return (
    <RadioGroup value={value} className="flex flex-wrap items-center gap-1" aria-label={t('ariaLabel')}>
      <div className="pillbar">{storageOptions.map(button)}</div>
      <div className="pillbar">{button(offOption)}</div>
    </RadioGroup>
  )
}
