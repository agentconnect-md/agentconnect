import { useTranslations } from 'next-intl'
import { AgentMark } from '@/components/marks'
import { Icon } from '@/components/ui'
import { Select } from '@/components/ui/Select'
import { acpRuntime, useAcpRegistry } from '@/lib/acp-registry'
import { IMAGE_BINARY_MISSING_LABEL, runtimeLabel, runtimeWarning } from '@/lib/data'

export function RuntimeSelect({
  value,
  options,
  needsLogin,
  imageBinaryMissing,
  onChange,
  ariaLabel
}: {
  value: string
  options: readonly string[]
  // Login warnings never disable choices; logged-out placement is supported (preset-agents.md §3.2).
  needsLogin?: readonly string[]
  imageBinaryMissing?: readonly string[]
  onChange: (value: string) => void
  ariaLabel?: string
}) {
  const t = useTranslations('Agents.dialog.runtimeSelect')
  const label = ariaLabel ?? t('runtime')
  const loginHint = t('loginHint')
  const registry = useAcpRegistry()
  const rows = options
    .map((id) => {
      const warning = runtimeWarning({
        authRequired: needsLogin?.includes(id),
        unavailableReason: imageBinaryMissing?.includes(id) ? 'image-binary-missing' : undefined
      })
      return {
        value: id,
        label: runtimeLabel(id, acpRuntime(registry, id)?.name),
        warning,
        title: warning === 'image-binary-missing' ? IMAGE_BINARY_MISSING_LABEL : warning ? loginHint : undefined,
        // Runtimes that still need a login sit together under a rule at the end.
        group: warning === 'auth-required' ? 'login' : undefined
      }
    })
    .sort((a, b) => Number(a.warning === 'auth-required') - Number(b.warning === 'auth-required'))
  const selected = rows.find((row) => row.value === value) ?? rows[0]
  return (
    <Select
      ariaLabel={label}
      value={selected?.value ?? value}
      options={rows}
      onChange={onChange}
      disabled={rows.length === 0}
      width={280}
      matchTriggerWidth
      triggerClassName="flex w-full"
      menuClassName="p-2 shadow-(--shadow-xl)"
      optionClassName="min-h-10 gap-3 rounded-md px-2 py-[6px] text-[13px]"
      groupHeader={(_, first) => (first ? null : <div className="dmsep" aria-hidden="true" />)}
      trigger={(props, open) => (
        <button
          {...props}
          className={`inp relative w-full cursor-pointer text-left outline-none transition-[background-color,border-color,box-shadow] ${
            open
              ? 'border-(--border-strong) shadow-(--focus-shadow)'
              : 'hover:border-(--border-strong) hover:bg-(--surface-hover)'
          }`}
          aria-label={label}
        >
          <span className="inline-flex min-w-0 items-center gap-2">
            {value ? (
              <>
                <span className="imark h-5 w-5 flex-none rounded-[5px]">
                  <AgentMark model={selected?.value ?? value} />
                </span>
                <span className="truncate">{selected?.label ?? value}</span>
                {/* Keep the warning visible when the narrow field closes its menu. */}
                {selected?.warning && (
                  <span className="flex-none" title={selected.title}>
                    <Icon name="triangle-exclamation-point" size={13} color="var(--status-paused)" />
                  </span>
                )}
              </>
            ) : (
              // An unplaced agent has no selection; do not display the first option as selected.
              <span className="truncate text-(--text-tertiary)">{t('selectRuntime')}</span>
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
      renderOption={(row, isSelected) => (
        <>
          <span className="imark h-7 w-7 flex-none rounded-md">
            <AgentMark model={row.value} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
            <span>{row.label}</span>
            {row.warning && (
              <span className="flex items-start gap-[4px] font-sans text-[11px] font-medium leading-normal text-(--status-paused)">
                <Icon name="triangle-exclamation-point" size={11} className="mt-[2px] flex-none" />
                <span>{row.warning === 'image-binary-missing' ? IMAGE_BINARY_MISSING_LABEL : t('loginRequired')}</span>
              </span>
            )}
          </span>
          {isSelected && <Icon name="check" size={16} color="var(--brand)" className="flex-none" />}
        </>
      )}
    />
  )
}
