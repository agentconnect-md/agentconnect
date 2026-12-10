'use client'

import { useId, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useTranslations } from 'next-intl'
import type { Agent } from '@/lib/data'
import { agentLabel } from '@/lib/data'
import { AgentIconView } from '@/components/marks'
import { Icon } from '@/components/ui'
import { isImeKey } from '@/lib/ime'

/** Type-to-find combobox that hands the picked agent to the topology. */
export function AgentSearch({ agents, onPick }: { agents: Agent[]; onPick: (agentId: string) => void }) {
  const t = useTranslations('Agents.reachability')
  const listboxId = useId()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return needle
      ? agents.filter((agent) => `${agentLabel(agent)} ${agent.name}`.toLowerCase().includes(needle))
      : agents
  }, [agents, query])

  const pick = (agentId: string) => {
    onPick(agentId)
    setQuery('')
    setOpen(false)
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(event)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setOpen(true)
      if (matches.length === 0) return
      setActiveIndex((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
    } else if (event.key === 'Enter') {
      const match = open ? matches[activeIndex] : undefined
      if (!match) return
      event.preventDefault()
      pick(match.id)
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
  }

  return (
    <div className="relative min-w-0 flex-1 desktop:max-w-[280px]">
      <label
        className={open ? 'search focus h-10 max-w-none desktop:h-[34px]' : 'search h-10 max-w-none desktop:h-[34px]'}
      >
        <Icon name="search" size={15} className="flex-none text-(--text-tertiary)" />
        <input
          type="text"
          role="combobox"
          aria-label={t('findAgent')}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={open && matches[activeIndex] ? `${listboxId}-${matches[activeIndex].id}` : undefined}
          placeholder={t('findAgent')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setActiveIndex(0)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          // Below 16px iOS zooms the whole page when the field takes focus.
          className="srinput text-[16px] desktop:text-[13px]"
        />
      </label>
      {open && (
        <div id={listboxId} role="listbox" aria-label={t('findAgent')} className="fmenu right-0 max-h-[264px]">
          {matches.length === 0 ? (
            <div className="px-2 py-[7px] font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
              {t('noMatches')}
            </div>
          ) : (
            matches.map((agent, index) => (
              <div
                key={agent.id}
                id={`${listboxId}-${agent.id}`}
                role="option"
                aria-selected={index === activeIndex}
                // Keep focus in the input so blur does not close the list before the pick lands.
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => pick(agent.id)}
                onPointerEnter={() => setActiveIndex(index)}
                className={
                  index === activeIndex ? 'fopt on min-h-10 desktop:min-h-[34px]' : 'fopt min-h-10 desktop:min-h-[34px]'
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
