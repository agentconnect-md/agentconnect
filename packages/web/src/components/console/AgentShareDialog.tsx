'use client'

// An agent's Share dialog and the same controls inline in Add and Edit agent: people, general access and In chat.
import { useId, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { Dialog } from '@/components/ui/Dialog'
import { useHoverCard } from '@/components/ui/HoverCard'
import { ShareAddPeople } from '@/components/console/ShareAddPeople'
import { ShareFooter } from '@/components/console/ShareFooter'
import { MemberAvatarStack, ShareAvatar, useSharePool } from '@/components/console/VisibilityField'
import { GroupMark } from '@/components/console/artifact/ArtifactShareAdd'
import { ShareMenu } from '@/components/console/artifact/ArtifactShareMenu'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import {
  ApiError,
  CHAT_ACCESS_UNSUPPORTED,
  memberDisplayName,
  type AgentChatAccess,
  type AgentOrgAccess,
  type AgentSharingInput,
  type MemberDto
} from '@/lib/api'
import { agentLabel, type Agent, type ResourceVisibility } from '@/lib/data'

export interface AgentSharingValue {
  visibility: ResourceVisibility
  sharedWith: string[]
  chatAccess: AgentChatAccess
  /** The listed people who can chat but not edit. */
  chatOnly: string[]
  /** What everyone in the organization gets while the agent is shared with them. */
  orgAccess: AgentOrgAccess
}

export function agentSharingOf(
  agent: Pick<Agent, 'visibility' | 'sharedWith' | 'chatAccess' | 'chatOnly' | 'orgAccess'>
): AgentSharingValue {
  return {
    visibility: agent.visibility,
    sharedWith: agent.sharedWith,
    chatAccess: agent.chatAccess,
    chatOnly: agent.chatOnly,
    orgAccess: agent.orgAccess
  }
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id))

/** Order-insensitive equality of the people and their roles, plus every setting. */
export function sameAgentSharing(a: AgentSharingValue, b: AgentSharingValue): boolean {
  return (
    a.visibility === b.visibility &&
    a.chatAccess === b.chatAccess &&
    a.orgAccess === b.orgAccess &&
    sameIds(a.sharedWith, b.sharedWith) &&
    sameIds(a.chatOnly, b.chatOnly)
  )
}

/** Whether a person's role changed: someone on both sides moved between Can edit and Can chat, or was added as Can chat. */
function rolesChanged(from: AgentSharingValue, to: AgentSharingValue): boolean {
  return to.sharedWith.some((id) =>
    from.sharedWith.includes(id) ? from.chatOnly.includes(id) !== to.chatOnly.includes(id) : to.chatOnly.includes(id)
  )
}

/** The sharing body for a change from `from` to `to`; each role and In chat goes only when it changed, so a stale form keeps the stored one. */
export function agentSharingBody(from: AgentSharingValue, to: AgentSharingValue): AgentSharingInput {
  return {
    visibility: to.visibility,
    sharedWith: to.sharedWith,
    ...(rolesChanged(from, to) ? { chatOnly: to.chatOnly.filter((id) => to.sharedWith.includes(id)) } : {}),
    ...(to.orgAccess !== from.orgAccess ? { orgAccess: to.orgAccess } : {}),
    ...(to.chatAccess !== from.chatAccess ? { chatAccess: to.chatAccess } : {})
  }
}

/** What a change touched, so the row that made it can show the save: a person, General access or In chat. */
export type AgentSharingChange =
  { kind: 'add' | 'remove' | 'role'; userId: string } | { kind: 'access' } | { kind: 'orgRole' } | { kind: 'chat' }
type Section = 'people' | 'access' | 'chat'
const sectionOf = (change: AgentSharingChange): Section =>
  'userId' in change ? 'people' : change.kind === 'orgRole' ? 'access' : change.kind
const keyOf = (change: AgentSharingChange): string => ('userId' in change ? change.userId : change.kind)

const SECTION_TITLE = 'font-sans text-[14px] font-semibold leading-normal text-(--text-primary)'
const ERROR = 'font-sans text-[12px] font-normal leading-normal text-(--status-error)'
const DETAIL = 'block truncate font-sans text-[11.5px] leading-normal text-(--text-tertiary)'
const VALUE = 'truncate font-sans text-[14px] font-semibold leading-normal text-(--text-primary)'
const ROLE_TEXT = 'flex-none font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)'

/** A sharing or create error as the reader should see it: the chat access refusal in their language, anything else as sent. */
export function useSharingErrorMessage(): (error: unknown) => string {
  const t = useTranslations('Agents.share')
  return (error) =>
    error instanceof ApiError && error.code === CHAT_ACCESS_UNSUPPORTED
      ? t('errors.chatAccessUnsupported')
      : error instanceof Error
        ? error.message
        : String(error)
}

export function useOrgName(): string {
  const { activeOrg } = useOrgs()
  return activeOrg?.name || activeOrg?.slug || ''
}

/** Add people, People with access, General access and In chat, controlled; the caller decides when a change saves. */
export function AgentSharingFields({
  value,
  editable,
  busy = null,
  error = null,
  onChange
}: {
  value: AgentSharingValue
  editable: boolean
  /** The key of the row whose save is running: a member's id, `access`, `orgRole` or `chat`. */
  busy?: string | null
  error?: { section: Section; message: string } | null
  onChange: (next: AgentSharingValue, change: AgentSharingChange) => void
}) {
  const t = useTranslations('Agents.share')
  const peopleId = useId()
  const accessId = useId()
  const chatId = useId()
  const orgName = useOrgName()
  const { pool, accountIds } = useSharePool()
  const byId = useMemo(() => new Map(pool.map((m) => [m.userId, m])), [pool])
  const me = pool.find((m) => m.isCurrentUser)?.userId
  const saving = busy !== null
  const restricted = value.visibility === 'restricted'
  const listed = value.sharedWith.map((id) => byId.get(id)).filter((m): m is MemberDto => !!m)
  const candidates = editable ? pool.filter((m) => !value.sharedWith.includes(m.userId)) : []
  // A restricted agent keeps at least one member.
  const lastMember = restricted && value.sharedWith.length <= 1

  const change = (next: Partial<AgentSharingValue>, what: AgentSharingChange) => {
    if (!editable || saving) return
    onChange({ ...value, ...next }, what)
  }
  const pickAccess = (visibility: ResourceVisibility) =>
    change(
      {
        visibility,
        // Restricting an agent no one is listed on lists the person restricting it.
        sharedWith: visibility === 'restricted' && value.sharedWith.length === 0 && me ? [me] : value.sharedWith
      },
      { kind: 'access' }
    )
  const errorAt = (section: Section) =>
    error?.section === section ? (
      <div role="alert" className={ERROR}>
        {error.message}
      </div>
    ) : null

  const accessChoices = [
    { value: 'restricted' as const, label: t('restricted') },
    { value: 'org' as const, label: t('everyoneIn', { org: orgName }) }
  ]
  const chatChoices = [
    { value: 'conversation' as const, label: t('chat.conversation') },
    { value: 'restricted' as const, label: t('chat.restricted') }
  ]
  const roleChoices = [
    { value: 'edit' as const, label: t('role.edit') },
    { value: 'chat' as const, label: t('role.chat') }
  ]
  const roleLabel = (role: AgentOrgAccess) => roleChoices.find((c) => c.value === role)!.label
  const roleOf = (userId: string): AgentOrgAccess => (value.chatOnly.includes(userId) ? 'chat' : 'edit')
  const accessLabel = accessChoices.find((c) => c.value === value.visibility)!.label
  const chatLabel = chatChoices.find((c) => c.value === value.chatAccess)!.label

  return (
    <>
      {editable ? (
        <ShareAddPeople
          label={t('addPeople')}
          candidates={candidates}
          accountIds={accountIds}
          disabled={saving}
          adding={false}
          onPick={(m) => change({ sharedWith: [...value.sharedWith, m.userId] }, { kind: 'add', userId: m.userId })}
        />
      ) : null}
      <section className="flex flex-col gap-1" aria-labelledby={peopleId} data-agent-share-people="">
        <div id={peopleId} className={SECTION_TITLE}>
          {t('peopleWithAccess')}
        </div>
        <ul className="m-0 flex list-none flex-col p-0" aria-labelledby={peopleId}>
          <li data-share-person="owners" className="flex min-h-11 items-center gap-3 py-[6px]">
            <GroupMark icon="shield" size={32} />
            <span className="min-w-0 flex-1 truncate font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
              {t('orgOwners')}
            </span>
            <span className={ROLE_TEXT}>{t('alwaysHaveAccess')}</span>
          </li>
          {listed.map((m) => (
            <li key={m.userId} data-share-person={m.userId} className="flex min-h-11 items-center gap-3 py-[6px]">
              <ShareAvatar member={m} account={accountIds.has(m.userId)} size={32} fontSize={12} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
                  {m.userId === me ? t('you', { name: memberDisplayName(m) }) : memberDisplayName(m)}
                </span>
                {m.email ? <span className={DETAIL}>{m.email}</span> : null}
              </span>
              {editable ? (
                <ShareMenu
                  label={t('roleOf', { name: memberDisplayName(m) })}
                  value={roleOf(m.userId)}
                  choices={roleChoices}
                  // A restricted agent keeps its last member, so that row offers no Remove.
                  actions={
                    lastMember
                      ? []
                      : [
                          {
                            key: 'remove',
                            label: t('remove'),
                            danger: true,
                            onSelect: () =>
                              change(
                                {
                                  sharedWith: value.sharedWith.filter((id) => id !== m.userId),
                                  chatOnly: value.chatOnly.filter((id) => id !== m.userId)
                                },
                                { kind: 'remove', userId: m.userId }
                              )
                          }
                        ]
                  }
                  busy={busy === m.userId}
                  testId="role"
                  onPick={(role) =>
                    change(
                      {
                        chatOnly:
                          role === 'chat'
                            ? [...value.chatOnly, m.userId]
                            : value.chatOnly.filter((id) => id !== m.userId)
                      },
                      { kind: 'role', userId: m.userId }
                    )
                  }
                />
              ) : (
                <span className={ROLE_TEXT}>{roleLabel(roleOf(m.userId))}</span>
              )}
            </li>
          ))}
        </ul>
        {errorAt('people')}
      </section>
      <section className="flex flex-col gap-2" aria-labelledby={accessId} data-agent-share-access={value.visibility}>
        <div id={accessId} className={SECTION_TITLE}>
          {t('generalAccess')}
        </div>
        <div className="flex min-h-11 min-w-0 items-center gap-3">
          <GroupMark icon={restricted ? 'lock' : 'building'} size={32} />
          <div className="min-w-0 flex-1">
            {editable ? (
              <ShareMenu
                label={t('generalAccess')}
                value={value.visibility}
                choices={accessChoices}
                busy={busy === 'access'}
                strong
                align="start"
                width={260}
                testId="access"
                onPick={pickAccess}
              />
            ) : (
              <div className={VALUE}>{accessLabel}</div>
            )}
          </div>
          {restricted ? null : editable ? (
            <ShareMenu
              label={t('orgRole')}
              value={value.orgAccess}
              choices={roleChoices}
              busy={busy === 'orgRole'}
              testId="org-role"
              onPick={(orgAccess) => change({ orgAccess }, { kind: 'orgRole' })}
            />
          ) : (
            <span className={ROLE_TEXT}>{roleLabel(value.orgAccess)}</span>
          )}
        </div>
        {errorAt('access')}
      </section>
      <section className="flex flex-col gap-2" aria-labelledby={chatId} data-agent-share-chat={value.chatAccess}>
        <div className="flex items-center gap-[6px]">
          <span id={chatId} className={SECTION_TITLE}>
            {t('chat.title')}
          </span>
          <InfoTip label={t('chat.about')} lines={[t('chat.tooltip'), t('chat.tooltipExample')]} />
        </div>
        <div className="flex min-h-11 min-w-0 items-center gap-3">
          <GroupMark icon={value.chatAccess === 'conversation' ? 'messages-square' : 'lock'} size={32} />
          <div className="min-w-0 flex-1">
            {editable ? (
              <ShareMenu
                label={t('chat.title')}
                value={value.chatAccess}
                choices={chatChoices}
                busy={busy === 'chat'}
                strong
                align="start"
                width={260}
                testId="chat"
                onPick={(chatAccess) => change({ chatAccess }, { kind: 'chat' })}
              />
            ) : (
              <div className={VALUE}>{chatLabel}</div>
            )}
          </div>
        </div>
        {errorAt('chat')}
      </section>
    </>
  )
}

/** An info icon whose tooltip opens on hover and on keyboard focus, portaled and kept inside the viewport. */
function InfoTip({ label, lines }: { label: string; lines: string[] }) {
  const descriptionId = useId()
  const tip = useHoverCard({ width: 260, estimatedHeight: 96, focus: true })
  return (
    <span className="inline-flex">
      <button
        type="button"
        aria-label={label}
        {...tip.triggerProps}
        aria-describedby={descriptionId}
        data-agent-share-info=""
        className="inline-flex h-4 w-4 items-center justify-center rounded-full border-0 bg-transparent p-0 text-(--text-tertiary) transition-colors hover:text-(--text-primary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none"
        onKeyDown={(event) => {
          // Escape hides an open tooltip, not the dialog around it.
          if (event.key === 'Escape' && tip.open) {
            event.preventDefault()
            event.stopPropagation()
            tip.hide()
          }
        }}
      >
        <Icon name="info" size={13} />
      </button>
      <span id={descriptionId} className="sr-only">
        {lines.join(' ')}
      </span>
      {tip.card(
        <span
          data-agent-share-tip=""
          className="flex flex-col gap-1 font-sans text-[12px] font-medium leading-[1.45] break-words whitespace-normal text-(--text-primary)"
        >
          {lines.map((line) => (
            <span key={line}>{line}</span>
          ))}
        </span>
      )}
    </span>
  )
}

export function AgentShareDialog({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  // Escape the detail page's stacking contexts, as the other Share dialogs do.
  return createPortal(<AgentShareDialogContent agent={agent} onClose={onClose} />, document.body)
}

/** Each change saves at once through the sharing endpoint; Done only closes. */
function AgentShareDialogContent({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const t = useTranslations('Agents.share')
  const titleId = useId()
  const { saveAgentSharing } = useConsoleData()
  const errorMessage = useSharingErrorMessage()
  const { orgPath } = useOrgs()
  const [manualLink, setManualLink] = useState(false)
  const stored = agentSharingOf(agent)
  const storedKey = JSON.stringify(stored)
  const [value, setValue] = useState(stored)
  const [seen, setSeen] = useState(storedKey)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<{ section: Section; message: string } | null>(null)
  // The shown value follows the stored one, except while a save of ours is in flight.
  if (storedKey !== seen && busy === null) {
    setSeen(storedKey)
    setValue(stored)
  }
  const editable = agent.canManageSharing
  const link = new URL(orgPath(`/agents/${agent.id}`), window.location.origin).href

  const save = async (next: AgentSharingValue, what: AgentSharingChange) => {
    if (busy !== null) return
    const previous = value
    // A removed person stays on the list, showing the save, until it lands.
    if (what.kind !== 'remove') setValue(next)
    setBusy(keyOf(what))
    setError(null)
    try {
      setValue(agentSharingOf(await saveAgentSharing(agent.id, agentSharingBody(previous, next))))
    } catch (e) {
      setValue(previous)
      setError({ section: sectionOf(what), message: errorMessage(e) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog
      onClose={onClose}
      className="max-w-[520px]"
      aria-labelledby={titleId}
      data-agent-share-dialog=""
      data-share-editable={editable ? 'true' : 'false'}
    >
      <div className="modalhead">
        <span id={titleId} className="min-w-0 flex-1 truncate font-sans text-[18px] font-semibold leading-normal">
          {t('title', { name: agentLabel(agent) })}
        </span>
        <button type="button" className="iconbtn" aria-label={t('close')} title={t('close')} onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="modalbody flex flex-col gap-5">
        <AgentSharingFields
          value={value}
          editable={editable}
          busy={busy}
          error={error}
          onChange={(next, what) => void save(next, what)}
        />
        {manualLink ? (
          <div className="flex flex-col gap-2">
            <p role="alert" className="m-0 font-sans text-[12px] font-normal leading-normal text-(--text-secondary)">
              {t('copyFailed')}
            </p>
            <textarea
              className="inp w-full resize-none font-mono text-[12px]"
              aria-label={t('copyLink')}
              value={link}
              readOnly
              rows={2}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
            />
          </div>
        ) : null}
      </div>
      <ShareFooter
        link={link}
        labels={{ copyLink: t('copyLink'), copied: t('copied'), done: t('done') }}
        onCopyFailed={() => setManualLink(true)}
        onDone={onClose}
      />
    </Dialog>
  )
}

/** The Access card's summary: who has access as avatars, General access and In chat, and Share for whoever may change it. */
export function AgentAccessSummary({ agent, onShare }: { agent: Agent; onShare: (() => void) | null }) {
  const t = useTranslations('Agents.share')
  const orgName = useOrgName()
  const { pool } = useSharePool()
  const listed = agent.sharedWith.map((id) => pool.find((m) => m.userId === id)).filter((m): m is MemberDto => !!m)
  const line = (icon: string, label: string, text: string, attr: Record<string, string>): ReactNode => (
    <div className="flex min-w-0 items-center gap-[6px] font-sans text-[12.5px] leading-normal" {...attr}>
      <Icon name={icon} size={13} color="var(--text-tertiary)" className="flex-none" />
      <span className="flex-none text-(--text-tertiary)">{label}</span>
      <span className="truncate font-medium text-(--text-primary)">{text}</span>
    </div>
  )
  return (
    <div className="flex items-start gap-3" data-agent-access-summary="">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {listed.length > 0 ? <MemberAvatarStack members={listed} /> : null}
        {line(
          agent.visibility === 'restricted' ? 'lock' : 'building',
          t('generalAccess'),
          agent.visibility === 'restricted' ? t('restricted') : t('everyoneIn', { org: orgName }),
          { 'data-agent-access-general': agent.visibility }
        )}
        {line(
          agent.chatAccess === 'conversation' ? 'messages-square' : 'lock',
          t('chat.title'),
          agent.chatAccess === 'conversation' ? t('chat.conversation') : t('chat.restricted'),
          { 'data-agent-access-chat': agent.chatAccess }
        )}
      </div>
      {onShare ? (
        <Button variant="secondary" size="xs" className="flex-none" data-agent-share-open="" onClick={onShare}>
          <Icon name="user-plus" size={14} />
          {t('share')}
        </Button>
      ) : null}
    </div>
  )
}
