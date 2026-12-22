'use client'

// The Share dialog's "Add people or groups" (artifacts.md §6.4): members, the organization, the recorded conversation, or a typed chat identity.
import { useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { useCombobox } from '@/components/ui/useCombobox'
import { Spinner } from '@/components/marks'
import { ShareAvatar } from '@/components/console/VisibilityField'
import { memberDisplayName, type MemberDto } from '@/lib/api'
import type { ArtifactGrantRole, ArtifactPrincipal } from '@/lib/artifact'
import { chatIdentityOf, principalKey } from '@/lib/artifact-share'
import { ShareMenu } from './ArtifactShareMenu'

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
  const [query, setQuery] = useState('')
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
  const box = useCombobox({
    options: shown,
    keyOf: (o) => principalKey(o.principal),
    disabled: busy,
    keepOpenEmpty: true,
    onPick: (o) => {
      setQuery('')
      onPick(o.principal)
    }
  })

  return (
    <div className="flex flex-col gap-1" data-artifact-share-add="">
      <div className="flex items-center gap-2">
        <div className="inp min-w-0 flex-1 gap-2">
          <Icon name="user-plus" size={15} color="var(--text-tertiary)" className="flex-none" />
          <input
            type="text"
            {...box.inputProps}
            aria-label={t('addPeople')}
            aria-busy={busy}
            placeholder={t('addPeople')}
            value={query}
            className="min-w-0 flex-1 border-0 bg-transparent p-0 font-sans text-[13px] font-normal leading-normal text-(--text-primary) outline-none placeholder:text-(--text-tertiary)"
            onChange={(event) => {
              setQuery(event.target.value)
              box.queryChanged()
            }}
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
        {...box.listProps}
        aria-label={t('addPeople')}
        hidden={!box.open}
        className="m-0 max-h-[220px] list-none overflow-auto rounded-md border border-(--border-default) bg-(--surface-card) p-1 shadow-(--shadow-xs)"
      >
        {box.open && shown.length === 0 ? (
          <li className="px-2 py-[6px] font-sans text-[12px] font-normal leading-[1.4] text-(--text-tertiary)">
            {t('noMatches')}
          </li>
        ) : null}
        {box.open
          ? shown.map((o) => {
              const on = o === box.active
              return (
                <li
                  key={principalKey(o.principal)}
                  {...box.optionProps(o)}
                  data-share-option={principalKey(o.principal)}
                  className={`flex cursor-pointer items-center gap-[10px] rounded-md px-2 py-[6px] ${
                    on ? 'bg-(--surface-hover)' : 'hover:bg-(--surface-hover)'
                  }`}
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
