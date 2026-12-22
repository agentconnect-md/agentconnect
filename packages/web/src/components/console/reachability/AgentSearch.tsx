'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { Agent } from '@/lib/data'
import { agentLabel } from '@/lib/data'
import { AgentIconView } from '@/components/marks'
import { Icon } from '@/components/ui'
import { useCombobox } from '@/components/ui/useCombobox'

/** Type-to-find combobox that hands the picked agent to the topology. */
export function AgentSearch({ agents, onPick }: { agents: Agent[]; onPick: (agentId: string) => void }) {
  const t = useTranslations('Agents.reachability')
  const [query, setQuery] = useState('')
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return needle
      ? agents.filter((agent) => `${agentLabel(agent)} ${agent.name}`.toLowerCase().includes(needle))
      : agents
  }, [agents, query])
  const box = useCombobox({
    options: matches,
    keyOf: (agent) => agent.id,
    keepOpenEmpty: true,
    onPick: (agent) => {
      onPick(agent.id)
      setQuery('')
    }
  })

  return (
    <div className="relative min-w-0 flex-1 desktop:max-w-[280px]">
      <label
        className={
          box.open ? 'search focus h-10 max-w-none desktop:h-[34px]' : 'search h-10 max-w-none desktop:h-[34px]'
        }
      >
        <Icon name="search" size={15} className="flex-none text-(--text-tertiary)" />
        <input
          type="text"
          {...box.inputProps}
          aria-label={t('findAgent')}
          placeholder={t('findAgent')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            box.queryChanged()
          }}
          // Below 16px iOS zooms the whole page when the field takes focus.
          className="srinput text-[16px] desktop:text-[13px]"
        />
      </label>
      {box.open && (
        <div {...box.listProps} aria-label={t('findAgent')} className="fmenu right-0 max-h-[264px]">
          {matches.length === 0 ? (
            <div className="px-2 py-[7px] font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
              {t('noMatches')}
            </div>
          ) : (
            matches.map((agent) => (
              <div
                key={agent.id}
                {...box.optionProps(agent)}
                className={
                  agent === box.active ? 'fopt on min-h-10 desktop:min-h-[34px]' : 'fopt min-h-10 desktop:min-h-[34px]'
                }
              >
                <span className="flex h-5 w-5 flex-none items-center justify-center [&>svg]:h-full [&>svg]:w-full">
                  <AgentIconView icon={agent.icon} runtime={agent.runtime} size={20} />
                </span>
                <span className="min-w-0 flex-1 truncate">{agentLabel(agent)}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  )
}
