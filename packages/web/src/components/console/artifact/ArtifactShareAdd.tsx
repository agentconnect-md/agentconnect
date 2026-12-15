'use client'

// The Share dialog's "Add people or groups" (artifacts.md §6.4): members, the organization, the recorded conversation, or a typed chat identity.
import { useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { ShareAvatar } from '@/components/console/VisibilityField'
import { memberDisplayName, type MemberDto } from '@/lib/api'
import type { ArtifactGrantRole, ArtifactPrincipal } from '@/lib/artifact'
import { chatIdentityOf, principalKey } from '@/lib/artifact-share'
import { ShareMenu } from './ArtifactShareMenu'
import { isImeKey } from '@/lib/ime'

/** One thing that can be put on the list. */
export interface AddOption {
  principal: ArtifactPrincipal
  label: string
  detail: string
  mark: ReactNode
  /** Text the query matches besides the label. */
  search?: string
}

/** A member as an option. */
export function memberOption(member: MemberDto): AddOption {
  return {
    principal: { kind: 'identity', identity: `user:${member.userId}` },
    label: memberDisplayName(member),
    detail: member.email ?? member.role,
    mark: <ShareAvatar member={member} account={false} size={26} fontSize={10} />,
    search: member.email ?? ''
  }
}

export function AddPeople({
  options,
  listed,
  role,
  busy,
  onRole,
  onPick
}: {
  /** Members and groups not yet on the list. */
  options: AddOption[]
  /** The keys of the entries already on the list, and the owner's. */
  listed: ReadonlySet<string>
  role: ArtifactGrantRole
  busy: boolean
  onRole: (role: ArtifactGrantRole) => void
  onPick: (principal: ArtifactPrincipal) => void
}) {
  const t = useTranslations('Artifacts.share')
  const listId = useId()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const q = query.trim().toLowerCase()
  const matched = options.filter(
    (o) => !q || o.label.toLowerCase().includes(q) || (o.search ?? '').toLowerCase().includes(q)
  )
  // A typed chat identity that is not on the list yet can be added before it is linked.
  const chat = chatIdentityOf(query)
  const chatOption: AddOption | null =
    chat && !listed.has(principalKey({ kind: 'identity', identity: chat }))
      ? {
          principal: { kind: 'identity', identity: chat },
          label: t('addChat', { identity: chat }),
          detail: t('notLinked'),
          mark: <GroupMark icon="message-circle" />
        }
      : null
  const shown = chatOption ? [chatOption, ...matched] : matched
  const listOpen = open && !busy
  const active = listOpen ? shown[Math.min(activeIndex, shown.length - 1)] : undefined
  const optionId = (o: AddOption) => `${listId}-${principalKey(o.principal).replace(/[^A-Za-z0-9_-]/g, '_')}`

  const pick = (o: AddOption) => {
    setQuery('')
    setOpen(false)
    setActiveIndex(0)
    onPick(o.principal)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(event)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!listOpen) {
        setOpen(true)
        setActiveIndex(0)
        return
      }
      if (shown.length === 0) return
      const index = Math.min(activeIndex, shown.length - 1)
      setActiveIndex(event.key === 'ArrowDown' ? (index + 1) % shown.length : (index - 1 + shown.length) % shown.length)
    } else if (event.key === 'Enter' && active) {
      event.preventDefault()
      pick(active)
    } else if (event.key === 'Escape' && listOpen) {
      // Close the suggestions, not the dialog.
      event.preventDefault()
      setOpen(false)
    }
  }

  return (
    <div className="flex flex-col gap-1" data-artifact-share-add="">
      <div className="flex items-center gap-2">
        <div className="inp min-w-0 flex-1 gap-2">
          <Icon name="user-plus" size={15} color="var(--text-tertiary)" className="flex-none" />
          <input
            type="text"
            role="combobox"
            aria-label={t('addPeople')}
            aria-autocomplete="list"
            aria-expanded={listOpen}
            aria-controls={listId}
            aria-activedescendant={active ? optionId(active) : undefined}
            aria-busy={busy}
            placeholder={t('addPeople')}
            value={query}
            autoComplete="off"
            className="min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-[13px] font-normal leading-normal text-(--text-primary) outline-none placeholder:text-(--text-tertiary)"
            onChange={(event) => {
              setQuery(event.target.value)
              setOpen(true)
              setActiveIndex(0)
            }}
            onFocus={() => setOpen(true)}
            onClick={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onKeyDown={onKeyDown}
          />
          {busy ? <Spinner size={13} /> : null}
        </div>
        <ShareMenu
          label={t('addRole')}
          value={role}
          choices={[
            { value: 'viewer', label: t('role.viewer') },
            { value: 'editor', label: t('role.editor') }
          ]}
          testId="add-role"
          onPick={onRole}
        />
      </div>
      <ul
        id={listId}
        role="listbox"
        aria-label={t('addPeople')}
        hidden={!listOpen}
        className="m-0 max-h-[220px] list-none overflow-auto rounded-md border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-xs)"
      >
        {listOpen && shown.length === 0 ? (
          <li className="px-2 py-[6px] font-sans text-[12px] font-normal leading-[1.4] text-(--text-tertiary)">
            {t('noMatches')}
          </li>
        ) : null}
        {listOpen
          ? shown.map((o) => {
              const on = o === active
              return (
                <li
                  key={principalKey(o.principal)}
                  id={optionId(o)}
                  role="option"
                  aria-selected={on}
                  data-share-option={principalKey(o.principal)}
                  className={`flex cursor-pointer items-center gap-[10px] rounded-md px-2 py-[6px] ${
                    on ? 'bg-(--surface-hover)' : 'hover:bg-(--surface-hover)'
                  }`}
                  // Keep focus in the field so the pick lands before blur closes the list.
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(shown.indexOf(o))}
                  onClick={() => pick(o)}
                >
                  {o.mark}
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-sans text-[12.5px] font-medium leading-normal text-(--text-primary)">
                      {o.label}
                    </span>
                    <span className="truncate font-sans text-[11px] leading-normal text-(--text-tertiary)">
                      {o.detail}
                    </span>
                  </span>
                </li>
              )
            })
          : null}
      </ul>
    </div>
  )
}

/** A round mark for a group or a chat identity, the size of a member's avatar in the list. */
export function GroupMark({ icon, size = 26 }: { icon: string; size?: number }) {
  return (
    <span
      className={`flex flex-none items-center justify-center rounded-full bg-(--surface-active) ${
        size === 26 ? 'h-[26px] w-[26px]' : 'h-8 w-8'
      }`}
    >
      <Icon name={icon} size={size === 26 ? 14 : 16} color="var(--text-secondary)" />
    </span>
  )
}
