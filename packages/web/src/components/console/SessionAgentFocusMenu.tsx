'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { Icon } from '@/components/ui'
import { DropdownMenu, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem } from '@/components/ui/DropdownMenu'
import { useTranslations } from 'next-intl'

export interface SessionAgentFocusOption {
  agentId: string
  label: string
  href?: string
  avatar: ReactNode
}

export function SessionAgentFocusMenu({
  options,
  value,
  onChange
}: {
  options: SessionAgentFocusOption[]
  value: string
  onChange: (agentId: string) => void
}) {
  const t = useTranslations('Sessions.focusMenu')
  const selected = options.find((option) => option.agentId === value) ?? options[0]

  if (!selected) return null

  if (options.length === 1) {
    return selected.href ? (
      <Link className="lnk min-w-0 flex-[0_1_auto] text-[12.5px] text-(--text-secondary)" href={selected.href}>
        <span className="av h-[18px] w-[18px] flex-none rounded-[5px]">{selected.avatar}</span>
        <span className="truncate">{selected.label}</span>
      </Link>
    ) : (
      <span className="lnk min-w-0 flex-[0_1_auto] cursor-default text-[12.5px] text-(--text-secondary)">
        <span className="av h-[18px] w-[18px] flex-none rounded-[5px]">{selected.avatar}</span>
        <span className="truncate">{selected.label}</span>
      </span>
    )
  }

  return (
    <div className="flex min-w-0 flex-[0_1_auto]">
      <DropdownMenu
        align="start"
        sideOffset={7}
        ariaLabel={t('focus')}
        className="z-50 w-[280px] max-w-[calc(100vw-32px)] rounded-[9px] border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-lg)"
        trigger={
          <button
            type="button"
            aria-label={`Focused agent: ${selected.label}`}
            className="inline-flex h-[26px] min-w-0 cursor-pointer items-center gap-[7px] rounded-md border-0 bg-transparent px-1 font-sans text-[12.5px] font-semibold leading-normal text-(--text-secondary) hover:bg-(--surface-hover) hover:text-(--text-primary) focus-visible:outline-none focus-visible:shadow-(--focus-ring)"
          >
            <span className="av h-[18px] w-[18px] flex-none rounded-[5px]">{selected.avatar}</span>
            <span className="truncate">{selected.label}</span>
            <span className="flex-none text-(--text-tertiary)">+{options.length - 1}</span>
            <Icon name="chevron-down" size={13} color="var(--text-tertiary)" className="flex-none" />
          </button>
        }
      >
        <MenuLabel className="px-2 pt-[5px] pb-1 font-sans text-[10.5px] font-semibold leading-normal tracking-[0.06em] text-(--text-tertiary) uppercase">
          {t('focus')}
        </MenuLabel>
        <MenuRadioGroup
          value={selected.agentId}
          onValueChange={onChange}
          className="max-h-[300px] overflow-y-auto overflow-x-hidden"
        >
          {options.map((option) => {
            const active = option.agentId === selected.agentId
            return (
              <div
                key={option.agentId}
                role="none"
                className={`flex items-center rounded-md ${
                  active
                    ? 'bg-(--surface-hover) text-(--text-primary)'
                    : 'text-(--text-primary) hover:bg-(--surface-hover)'
                }`}
              >
                <MenuRadioItem
                  value={option.agentId}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-[9px] border-0 bg-transparent px-2 py-[7px] text-left font-sans text-[13px] font-semibold leading-normal text-inherit"
                >
                  <span className="av h-6 w-6 flex-none rounded-sm">{option.avatar}</span>
                  <span className="truncate">{option.label}</span>
                </MenuRadioItem>
                {option.href && (
                  <MenuItem asChild>
                    <Link
                      href={option.href}
                      title={`Open ${option.label}`}
                      aria-label={`Open ${option.label}`}
                      className="iconbtn mr-[6px] flex h-7 w-7 flex-none items-center justify-center bg-(--surface-card) no-underline"
                    >
                      <Icon name="arrow-up-right" size={14} />
                    </Link>
                  </MenuItem>
                )}
              </div>
            )
          })}
        </MenuRadioGroup>
      </DropdownMenu>
    </div>
  )
}
