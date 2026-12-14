'use client'

import { Tabs, TabList, TabTrigger, TabPanel } from '@/components/ui/Tabs'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { AgentIconView } from '@/components/marks'
import { ShareAvatar } from '@/components/console/VisibilityField'
import { memberDisplayName, type MemberDto } from '@/lib/api'
import type { Agent } from '@/lib/data'
import { isImeKey } from '@/lib/ime'

export interface PickerAgent {
  id: string
  label: string
  icon: Agent['icon']
  runtime: string
  /** Why it can't take a session now; it can still be switched to, not added. */
  unavailable?: string
}

export interface PickerPerson {
  member: MemberDto
  account: boolean
  /** The agent in the conversation this person can't use; sending waits until they are removed. */
  cantUse?: string
}

type Tab = 'agents' | 'people'

const STACK_MAX = 3
const TRIGGER =
  'inline-flex h-[30px] min-w-0 max-w-full items-center gap-[7px] rounded-sm px-2 font-sans text-[12.5px] font-medium leading-normal text-(--text-primary) hover:bg-(--surface-hover) focus-visible:shadow-(--focus-ring) focus-visible:outline-none'
const ROW_BUTTON =
  'flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2 py-[5px] text-left font-sans text-[12px] font-medium leading-normal text-(--text-primary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none'
const CHIP =
  'mr-1 inline-flex h-[22px] flex-none cursor-pointer items-center gap-[3px] rounded-full border px-2 font-sans text-[11.5px] font-medium leading-normal focus-visible:shadow-(--focus-ring) focus-visible:outline-none'

const matches = (label: string, query: string, extra = '') => {
  const q = query.trim().toLowerCase()
  return q === '' || label.toLowerCase().includes(q) || extra.toLowerCase().includes(q)
}

/** The home composer's Chat with: who the conversation starts with. A name switches to that agent; Add brings another one in; People are shared with. */
export function ChatWithPicker({
  agents,
  primaryId,
  addedIds,
  people,
  pickedIds,
  open,
  className,
  onOpenChange,
  onSwitch,
  onToggleAgent,
  onTogglePerson
}: {
  agents: readonly PickerAgent[]
  primaryId: string
  addedIds: readonly string[]
  /** Everyone who can be picked, and those already picked. */
  people: readonly PickerPerson[]
  pickedIds: readonly string[]
  open: boolean
  className?: string
  onOpenChange: (open: boolean) => void
  onSwitch: (agentId: string) => void
  onToggleAgent: (agentId: string) => void
  onTogglePerson: (userId: string) => void
}) {
  const t = useTranslations('Home.composer')
  const tm = useTranslations('Common.composerMenu')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const [tab, setTab] = useState<Tab>('agents')
  const [query, setQuery] = useState('')
  // Switching is what people come here for most, so every open starts on Agents with no filter.
  useEffect(() => {
    if (!open) return
    setTab('agents')
    setQuery('')
  }, [open])

  const primary = agents.find((a) => a.id === primaryId)
  const added = addedIds.flatMap((id) => agents.filter((a) => a.id === id))
  const picked = pickedIds.flatMap((id) => people.filter((p) => p.member.userId === id))
  const faces = [
    ...[...(primary ? [primary] : []), ...added].map((a) => ({ kind: 'agent' as const, key: a.id, agent: a })),
    ...picked.map((p) => ({ kind: 'person' as const, key: p.member.userId, person: p }))
  ]
  const shown = faces.length > STACK_MAX ? faces.slice(0, STACK_MAX - 1) : faces
  const names = [...(primary ? [primary.label] : []), ...added.map((a) => a.label)].concat(
    picked.map((p) => memberDisplayName(p.member))
  )

  const visibleAgents = agents.filter((a) => matches(a.label, query))
  const visiblePeople = people.filter((p) => matches(memberDisplayName(p.member), query, p.member.email ?? undefined))

  const close = () => {
    onOpenChange(false)
    requestAnimationFrame(() => triggerRef.current?.focus())
  }
  const switchTo = (id: string) => {
    onSwitch(id)
    close()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeKey(event)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    const inSearch = event.target instanceof HTMLInputElement
    if (inSearch && event.key === 'Enter') {
      event.preventDefault()
      if (tab === 'agents' && visibleAgents[0]) switchTo(visibleAgents[0].id)
      if (tab === 'people' && visiblePeople[0]) onTogglePerson(visiblePeople[0].member.userId)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-picker-row]'))
    if (!rows.length) return
    const current = rows.indexOf(document.activeElement as HTMLButtonElement)
    const step = event.key === 'ArrowDown' ? 1 : -1
    const next = current === -1 ? (step === 1 ? 0 : rows.length - 1) : (current + step + rows.length) % rows.length
    rows[next]?.focus()
  }

  return (
    <div className={`relative min-w-0 ${className ?? ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className={TRIGGER}
        aria-label={t('chatWithNames', { names: names.join(', ') })}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={t('chatWithNames', { names: names.join(', ') })}
        data-chat-with
        onClick={() => onOpenChange(!open)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          onOpenChange(true)
        }}
      >
        <span className="flex flex-none items-center">
          {shown.map((face, i) =>
            face.kind === 'agent' ? (
              <span
                key={face.key}
                className={`av relative h-4 w-4 flex-none rounded-xs ring-2 ring-(--surface-card) ${i ? '-ml-1' : ''}`}
                style={{ zIndex: STACK_MAX - i }}
              >
                <AgentIconView icon={face.agent.icon} runtime={face.agent.runtime} size={16} />
              </span>
            ) : (
              <span
                key={face.key}
                data-chat-with-person={face.key}
                className={`relative flex flex-none rounded-full ring-2 ${face.person.cantUse ? 'ring-(--status-paused)' : 'ring-(--surface-card)'} ${i ? '-ml-1' : ''}`}
                style={{ zIndex: STACK_MAX - i }}
              >
                <ShareAvatar member={face.person.member} account={face.person.account} size={16} fontSize={7} />
              </span>
            )
          )}
          {faces.length > STACK_MAX ? (
            <span className="relative -ml-1 flex h-4 min-w-4 flex-none items-center justify-center rounded-full bg-(--surface-active) px-1 font-sans text-[9px] font-semibold leading-normal text-(--text-secondary) ring-2 ring-(--surface-card)">
              +{faces.length - (STACK_MAX - 1)}
            </span>
          ) : null}
        </span>
        <span className="truncate">{primary?.label ?? ''}</span>
        <Icon name="chevron-down" size={13} color="var(--text-tertiary)" className="flex-none" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => onOpenChange(false)} />
          <Tabs
            value={tab}
            onValueChange={(next) => {
              setTab(next as Tab)
              setQuery('')
            }}
            id={menuId}
            role="dialog"
            aria-label={t('chatWith')}
            className="absolute top-[calc(100%+8px)] left-0 z-50 w-[288px] max-w-[calc(100vw-32px)] rounded-[9px] border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-lg)"
            onKeyDown={onKeyDown}
          >
            <TabList aria-label={t('chatWith')} className="pillbar mb-1 flex w-full">
              <TabTrigger
                value="agents"
                className={
                  tab === 'agents' ? 'pill on flex-1 px-2 py-1 text-[12px]' : 'pill flex-1 px-2 py-1 text-[12px]'
                }
              >
                {t('agentsTab')}
              </TabTrigger>
              <TabTrigger
                value="people"
                className={
                  tab === 'people' ? 'pill on flex-1 px-2 py-1 text-[12px]' : 'pill flex-1 px-2 py-1 text-[12px]'
                }
              >
                {t('peopleTab')}
              </TabTrigger>
            </TabList>
            <div className="px-1 pt-[3px]">
              <input
                type="search"
                role="searchbox"
                className="fsearch"
                aria-label={tab === 'agents' ? t('searchAgents') : t('searchPeople')}
                placeholder={tab === 'agents' ? t('searchAgents') : t('searchPeople')}
                value={query}
                autoFocus
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <TabPanel value={tab} values={['agents', 'people']} tabIndex={-1}>
              <ul className="m-0 max-h-[300px] list-none overflow-x-hidden overflow-y-auto p-0">
                {tab === 'agents'
                  ? visibleAgents.map((a) => {
                      const isPrimary = a.id === primaryId
                      const isAdded = addedIds.includes(a.id)
                      return (
                        <li
                          key={a.id}
                          data-picker-agent={a.id}
                          className={`group flex items-center rounded-md hover:bg-(--surface-hover) ${isPrimary ? 'bg-(--surface-hover)' : ''}`}
                        >
                          <button
                            type="button"
                            data-picker-row
                            aria-current={isPrimary ? 'true' : undefined}
                            title={a.unavailable}
                            className={`${ROW_BUTTON} ${a.unavailable ? 'opacity-55' : ''}`}
                            onClick={() => switchTo(a.id)}
                          >
                            <span className="relative flex-none">
                              <span className="av h-[18px] w-[18px] rounded-xs">
                                <AgentIconView icon={a.icon} runtime={a.runtime} size={18} />
                              </span>
                              {a.unavailable ? (
                                <span
                                  className="dot absolute -right-[2px] -bottom-[2px] h-[7px] w-[7px] ring-2 ring-(--surface-card)"
                                  style={{ background: 'var(--status-error)' }}
                                />
                              ) : null}
                            </span>
                            <span className="min-w-0 flex-1 truncate">{a.label}</span>
                          </button>
                          {isPrimary ? (
                            <Icon name="check" size={14} color="var(--brand)" className="mx-2 flex-none" />
                          ) : isAdded ? (
                            <button
                              type="button"
                              data-picker-remove={a.id}
                              aria-label={t('removeAgent', { agent: a.label })}
                              className={`${CHIP} border-transparent bg-transparent text-(--text-tertiary) group-hover:border-(--border-default) group-hover:bg-(--surface-card) group-hover:text-(--text-secondary) group-has-focus-visible:border-(--border-default) group-has-focus-visible:bg-(--surface-card)`}
                              onClick={() => onToggleAgent(a.id)}
                            >
                              <span className="inline-flex items-center gap-[3px] group-has-focus-visible:hidden group-hover:hidden [@media(hover:none)]:hidden">
                                <Icon name="check" size={12} />
                                {t('added')}
                              </span>
                              <span className="hidden group-has-focus-visible:inline group-hover:inline [@media(hover:none)]:inline">
                                {t('remove')}
                              </span>
                            </button>
                          ) : !a.unavailable ? (
                            <button
                              type="button"
                              data-picker-add={a.id}
                              aria-label={t('addAgent', { agent: a.label })}
                              className={`${CHIP} border-(--border-default) bg-(--surface-card) text-(--text-secondary) opacity-0 group-has-focus-visible:opacity-100 group-hover:opacity-100 hover:border-(--border-strong) hover:text-(--text-primary) [@media(hover:none)]:opacity-100`}
                              onClick={() => onToggleAgent(a.id)}
                            >
                              <Icon name="plus" size={12} />
                              {t('add')}
                            </button>
                          ) : null}
                        </li>
                      )
                    })
                  : visiblePeople.map((p) => {
                      const on = pickedIds.includes(p.member.userId)
                      const name = memberDisplayName(p.member)
                      const toggle = () => onTogglePerson(p.member.userId)
                      return (
                        <li
                          key={p.member.userId}
                          className="group flex items-center rounded-md hover:bg-(--surface-hover)"
                        >
                          <button
                            type="button"
                            data-picker-row
                            data-picker-person={p.member.userId}
                            aria-pressed={on}
                            title={p.cantUse ? t('cantUseAgent', { person: name, agent: p.cantUse }) : undefined}
                            className={ROW_BUTTON}
                            onClick={toggle}
                          >
                            <ShareAvatar member={p.member} account={p.account} size={18} fontSize={8} />
                            <span className="min-w-0 flex-1 truncate">{name}</span>
                            {p.cantUse ? (
                              <Icon
                                name="triangle-exclamation-point"
                                size={14}
                                color="var(--status-paused)"
                                className="flex-none"
                              />
                            ) : null}
                          </button>
                          {p.cantUse ? (
                            <button
                              type="button"
                              data-picker-person-remove={p.member.userId}
                              aria-label={t('removePerson', { person: name })}
                              className={`${CHIP} border-(--border-default) bg-(--surface-card) text-(--text-secondary) hover:border-(--border-strong) hover:text-(--text-primary)`}
                              onClick={toggle}
                            >
                              {t('remove')}
                            </button>
                          ) : on ? (
                            <button
                              type="button"
                              data-picker-person-remove={p.member.userId}
                              aria-label={t('removePerson', { person: name })}
                              className={`${CHIP} border-transparent bg-transparent text-(--text-tertiary) group-hover:border-(--border-default) group-hover:bg-(--surface-card) group-hover:text-(--text-secondary) group-has-focus-visible:border-(--border-default) group-has-focus-visible:bg-(--surface-card)`}
                              onClick={toggle}
                            >
                              <span className="inline-flex items-center gap-[3px] group-has-focus-visible:hidden group-hover:hidden [@media(hover:none)]:hidden">
                                <Icon name="check" size={12} />
                                {t('added')}
                              </span>
                              <span className="hidden group-has-focus-visible:inline group-hover:inline [@media(hover:none)]:inline">
                                {t('remove')}
                              </span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              data-picker-person-add={p.member.userId}
                              aria-label={t('addPerson', { person: name })}
                              className={`${CHIP} border-(--border-default) bg-(--surface-card) text-(--text-secondary) opacity-0 group-has-focus-visible:opacity-100 group-hover:opacity-100 hover:border-(--border-strong) hover:text-(--text-primary) [@media(hover:none)]:opacity-100`}
                              onClick={toggle}
                            >
                              <Icon name="plus" size={12} />
                              {t('add')}
                            </button>
                          )}
                        </li>
                      )
                    })}
                {(tab === 'agents' ? visibleAgents : visiblePeople).length === 0 ? (
                  <li className="fnohit">{tm('noMatches')}</li>
                ) : null}
              </ul>
            </TabPanel>
          </Tabs>
        </>
      )}
    </div>
  )
}
