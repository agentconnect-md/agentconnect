'use client'

// The session header's who: the agent's mark with its people's faces stacked, opening who is in the session and who can see it.

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { HeaderPopover, useHeaderPopover } from '@/components/ui/HeaderPopover'

export interface SessionAgentFocusOption {
  agentId: string
  label: string
  href?: string
  avatar: ReactNode
}

export interface HeaderPerson {
  id: string
  name: string
  /** Their handle and where they wrote from, under the name. */
  sub?: string
  /** A 22px face. */
  face: ReactNode
}

/** A person's line under their name: their handle and platform, or the platform alone when the handle is a raw member id. */
export function personSub(handle: string, platform: string): string {
  return handle.startsWith('@') && handle !== '@you' ? `${handle} · ${platform}` : platform
}

const ROW =
  'flex w-full min-w-0 items-center gap-[10px] rounded-[7px] px-2 py-[6px] text-left font-sans text-[13px] font-medium leading-normal text-(--text-primary)'
// Separates overlapping marks in the button's own background, so hover shows no outline.
const RING = 'shadow-[0_0_0_2px_var(--face-ring)] transition-shadow'
// A mark with no plate gets no ring: it would trace an invisible tile and cut into the next face.
const PLATE_RING = 'has-[>[data-agent-icon-plate]]:shadow-[0_0_0_2px_var(--face-ring)] transition-shadow'
const LABEL =
  'px-2 pt-[6px] pb-[3px] font-mono text-[10.5px] font-semibold leading-normal tracking-[.08em] text-(--text-tertiary) uppercase'

export function HeaderPeople({
  agents,
  focusAgentId,
  onFocusChange,
  agentSub,
  cron,
  people,
  footer
}: {
  /** The session's agents; several means the focus picks whose workspace the dock reads. */
  agents: SessionAgentFocusOption[]
  focusAgentId: string
  onFocusChange: (agentId: string) => void
  /** The focused agent's model and machine, quiet under its name. */
  agentSub?: string
  /** A scheduled session's schedule, in place of people. */
  cron?: { href: string; name: string }
  people: HeaderPerson[]
  /** Who can see the session, and changing it. */
  footer?: ReactNode
}) {
  const t = useTranslations('Sessions.detail.headerPeople')
  // Hover shows it; a click, tap or Enter keeps it open until clicked again, Escape or a click outside.
  const popover = useHeaderPopover()
  const focused = agents.find((agent) => agent.agentId === focusAgentId) ?? agents[0]

  const names = [focused?.label, ...people.map((person) => person.name)].filter(Boolean).join(', ')
  return (
    <HeaderPopover
      state={popover}
      openOnFocus={false}
      ariaLabel={t('dialog')}
      panelData={{ 'data-header-people-dialog': '' }}
      panelClassName="p-[6px] desktop:min-w-[280px]"
      trigger={(props) => (
        <button
          type="button"
          data-header-people=""
          aria-label={t('open', { names })}
          {...props}
          className="flex cursor-pointer items-center rounded-full border-0 bg-transparent px-1 py-[2px] transition-colors [--face-ring:var(--surface-app)] hover:bg-(--surface-hover) hover:[--face-ring:var(--surface-hover)]"
        >
          {focused ? (
            <span className={`av relative z-[3] h-[22px] w-[22px] flex-none rounded-[6px] ${PLATE_RING}`}>
              {focused.avatar}
            </span>
          ) : null}
          {people.slice(0, 2).map((person, i) => (
            <span
              key={person.id}
              style={{ zIndex: 2 - i }}
              className={`relative ml-[-4px] flex h-[22px] w-[22px] flex-none overflow-hidden rounded-full ${RING}`}
            >
              {person.face}
            </span>
          ))}
        </button>
      )}
    >
      <div className={LABEL}>{agents.length > 1 ? t('agents') : t('agent')}</div>
      {agents.map((agent) => {
        const on = agent.agentId === focused?.agentId
        const body = (
          <>
            <span className="av h-[22px] w-[22px] flex-none rounded-[6px]">{agent.avatar}</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{agent.label}</span>
              {on && agentSub ? (
                <span className="truncate font-mono text-[11px] font-normal leading-normal text-(--text-tertiary)">
                  {agentSub}
                </span>
              ) : null}
            </span>
          </>
        )
        return (
          <div key={agent.agentId} className="flex min-w-0 items-center gap-1">
            {agents.length > 1 ? (
              <button
                type="button"
                aria-pressed={on}
                data-header-people-agent={agent.agentId}
                onClick={() => onFocusChange(agent.agentId)}
                className={`${ROW} cursor-pointer border-0 hover:bg-(--surface-hover) ${on ? 'bg-(--surface-hover)' : 'bg-transparent'}`}
              >
                {body}
              </button>
            ) : (
              <span className={ROW}>{body}</span>
            )}
            {agent.href ? (
              <Link
                href={agent.href}
                title={t('openAgent', { agent: agent.label })}
                aria-label={t('openAgent', { agent: agent.label })}
                className="flex h-[26px] w-[26px] flex-none items-center justify-center rounded-[6px] text-(--text-tertiary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary)"
              >
                <Icon name="arrow-up-right" size={14} />
              </Link>
            ) : null}
          </div>
        )
      })}
      {cron ? (
        <>
          <div className={LABEL}>{t('schedule')}</div>
          <Link href={cron.href} className={`${ROW} no-underline transition-colors hover:bg-(--surface-hover)`}>
            <Icon name="calendar-clock" size={15} color="var(--text-tertiary)" className="flex-none" />
            <span className="truncate">{cron.name}</span>
          </Link>
        </>
      ) : null}
      {people.length > 0 ? (
        <>
          <div className={LABEL}>{t('people')}</div>
          {people.map((person) => (
            <div key={person.id} data-header-person="" className={ROW}>
              <span className="flex h-[22px] w-[22px] flex-none overflow-hidden rounded-full">{person.face}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{person.name}</span>
                {person.sub ? (
                  <span className="truncate text-[11.5px] font-normal text-(--text-tertiary)">{person.sub}</span>
                ) : null}
              </span>
            </div>
          ))}
        </>
      ) : null}
      {footer ? (
        <div className="mt-[6px] flex items-center border-t border-(--border-subtle) px-2 pt-[6px]">{footer}</div>
      ) : null}
    </HeaderPopover>
  )
}
