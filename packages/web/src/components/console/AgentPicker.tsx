import { useTranslations } from 'next-intl'
import { AgentIconView } from '@/components/marks'
import { Icon } from '@/components/ui'
import { Select } from '@/components/ui/Select'
import { agentLabel, type Agent } from '@/lib/data'

export function AgentPicker({
  agents,
  value,
  onPick,
  disabled
}: {
  agents: Agent[]
  value: string | null
  onPick: (id: string) => void
  disabled?: boolean
}) {
  const t = useTranslations('Integrations.dialog')
  const selected = agents.find((agent) => agent.id === value)
  return (
    <Select
      ariaLabel={t('agent')}
      value={value ?? ''}
      options={agents.map((agent) => ({ value: agent.id, label: agentLabel(agent), agent }))}
      onChange={(id) => id !== value && onPick(id)}
      disabled={disabled || agents.length === 0}
      matchTriggerWidth
      triggerClassName="flex w-full"
      menuClassName="p-2 shadow-(--shadow-xl)"
      optionClassName="min-h-10 gap-[9px] rounded-md px-2 py-[6px]"
      trigger={(props, open) => (
        <button
          {...props}
          className={`inp relative w-full cursor-pointer text-left outline-none transition-[background-color,border-color,box-shadow] ${
            open
              ? 'border-(--border-strong) shadow-(--focus-shadow)'
              : 'hover:border-(--border-strong) hover:bg-(--surface-hover)'
          }`}
          aria-label={t('agent')}
        >
          <span className="inline-flex min-w-0 items-center gap-[9px]">
            <span className="av h-[22px] w-[22px] flex-none rounded-[6px]">
              <AgentIconView icon={selected?.icon} runtime={selected?.runtime ?? ''} size={22} />
            </span>
            <span className="mono truncate text-[12.5px]">{selected ? agentLabel(selected) : t('chooseAgent')}</span>
          </span>
          <Icon
            name="chevron-down"
            size={15}
            color="var(--text-tertiary)"
            className={`flex-none transition-transform ${open ? 'rotate-180' : ''}`}
          />
        </button>
      )}
      renderOption={({ agent, label }, isSelected) => (
        <>
          <span className="av h-[22px] w-[22px] flex-none rounded-[6px]">
            <AgentIconView icon={agent.icon} runtime={agent.runtime} size={22} />
          </span>
          <span className="mono min-w-0 flex-1 truncate text-left text-[12.5px]">{label}</span>
          {isSelected && <Icon name="check" size={16} color="var(--brand)" className="flex-none" />}
        </>
      )}
    />
  )
}
