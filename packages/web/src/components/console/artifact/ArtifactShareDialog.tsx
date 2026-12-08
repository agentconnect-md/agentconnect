'use client'

// The Share dialog (artifacts.md §6.4): People with access, general access, Copy link, the editors-can-share switch and the links listed apart.
import { useId, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import useSWR, { useSWRConfig } from 'swr'
import { useTranslations } from 'next-intl'
import { isCodeHostProvider } from '@agentconnect.md/protocol/code-host'
import { Button, Icon, Toggle } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { Scrim } from '@/components/console/Scrim'
import { ShareAvatar } from '@/components/console/VisibilityField'
import {
  ApiError,
  listArtifactShares,
  memberDisplayName,
  removeArtifactAccess,
  setArtifactAccess,
  setArtifactEditorsCanShare,
  setArtifactGeneralAccess,
  transferArtifactOwnership
} from '@/lib/api'
import {
  artifactPath,
  type ArtifactAccessEntry,
  type ArtifactDto,
  type ArtifactGeneralAccessTier,
  type ArtifactGrantRole,
  type ArtifactPerson,
  type ArtifactPrincipal,
  type ArtifactSharing
} from '@/lib/artifact'
import {
  ARTIFACT_ACCESS_PRINCIPAL_INVALID,
  ARTIFACT_NO_CONVERSATION,
  ARTIFACT_SHARE_FORBIDDEN,
  ARTIFACT_TRANSFER_FORBIDDEN,
  ARTIFACT_TRANSFER_TARGET_INVALID,
  copyLinkAddress,
  generalAccessTiers,
  narrowsAccess,
  principalKey,
  principalOf,
  transferTargetOf,
  type ShareViewer
} from '@/lib/artifact-share'
import { ARTIFACT_CHANGED } from '@/lib/artifacts-page'
import { CODE_HOST_PROJECTION } from '@/lib/code-hosts'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { platformLabel } from '@/lib/platform-labels'
import { useProfile } from '@/lib/profile'
import { consoleKeys } from '@/lib/swr-keys'
import { AddPeople, GroupMark, memberOption, type AddOption } from './ArtifactShareAdd'
import { ShareMenu, type ShareMenuAction } from './ArtifactShareMenu'
import { ArtifactRevisionLinks, ManualCopy, PublicNotice, useCopy } from './ArtifactRevisionLinks'

/** What the dialog reads of an artifact; every sharing write answers a fresh copy. */
export type SharedArtifact = Pick<ArtifactDto, 'id' | 'title' | 'permissions' | 'role' | 'sharing' | 'viewerIsOwner'>

export function ArtifactShareDialog({
  artifact,
  revision,
  newest,
  onClose
}: {
  artifact: SharedArtifact
  /** The revision the viewer shows, which a new fixed-revision link stays on. */
  revision: number
  /** Whether that is the newest revision; an older one opens the fixed-revision links. */
  newest: boolean
  onClose: () => void
}) {
  // Escape the dock's and header's stacking contexts.
  return createPortal(
    <ShareDialogContent artifact={artifact} revision={revision} newest={newest} onClose={onClose} />,
    document.body
  )
}

type GeneralAccess = ArtifactSharing['generalAccess']
type Confirm =
  | { kind: 'remove'; key: string; principal: ArtifactPrincipal; name: string; self: boolean }
  | { kind: 'transfer'; key: string; userId: string; name: string }
  | { kind: 'access'; next: GeneralAccess }
type ErrorPlace = 'people' | 'access' | 'settings'

const SECTION_TITLE = 'font-sans text-[14px] font-semibold leading-normal text-(--text-primary)'
const HINT = 'font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)'
const ERROR = 'font-sans text-[12px] font-normal leading-normal text-(--status-error)'
const ROLE_TEXT = 'flex-none font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)'

/** A conversation's provider as people know it: a chat platform or a code host. */
function providerName(provider: string): string {
  return (
    platformLabel(provider)?.name || (isCodeHostProvider(provider) ? CODE_HOST_PROJECTION[provider].label : provider)
  )
}

function ShareDialogContent({
  artifact,
  revision,
  newest,
  onClose
}: {
  artifact: SharedArtifact
  revision: number
  newest: boolean
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.share')
  const titleId = useId()
  const { activeOrg, orgPath } = useOrgs()
  const { me } = useProfile()
  const { members } = useConsoleData()
  const { mutate } = useSWRConfig()
  const orgName = activeOrg?.name || activeOrg?.slug || ''
  const [current, setCurrent] = useState<SharedArtifact>(artifact)
  const { sharing, permissions } = current
  const canShare = permissions.share
  const general = sharing.generalAccess
  const place = sharing.conversation ? providerName(sharing.conversation.provider) : ''
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<{ where: ErrorPlace; message: string } | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [addRole, setAddRole] = useState<ArtifactGrantRole>('viewer')
  const [manualCopy, setManualCopy] = useState(false)
  const { copied, copy } = useCopy(() => setManualCopy(true))

  const sharesKey = consoleKeys.artifactShares(activeOrg?.id, artifact.id)
  const list = useSWR(sharesKey, ([, , , id]) => listArtifactShares(id), { revalidateOnFocus: false })
  const artifactKey = consoleKeys.artifact(activeOrg?.id, artifact.id)

  const memberById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members])
  const memberIds = useMemo(() => new Set(members.map((m) => m.userId)), [members])
  const viewer: ShareViewer = { artifact: current, userId: me?.userId ?? null }

  const refusal = (e: unknown): string => {
    if (!(e instanceof ApiError)) return t('errors.failed')
    switch (e.code) {
      case ARTIFACT_SHARE_FORBIDDEN:
      case ARTIFACT_TRANSFER_FORBIDDEN:
        return t('errors.forbidden')
      case ARTIFACT_ACCESS_PRINCIPAL_INVALID: {
        const reason = (e.details?.details as { reason?: string } | undefined)?.reason
        if (reason === 'owner') return t('errors.owner')
        if (reason === 'not-a-member') return t('errors.notMember', { org: orgName })
        if (reason === 'identity-shape') return t('errors.identityShape')
        if (reason === 'unknown-conversation') return t('errors.unknownConversation')
        if (reason === 'agent-editors-fixed') return t('errors.agentEditorsFixed')
        return t('errors.failed')
      }
      case ARTIFACT_TRANSFER_TARGET_INVALID:
        return t('errors.transferInvalid')
      case ARTIFACT_CHANGED:
        return t('errors.changed')
      case ARTIFACT_NO_CONVERSATION:
        return t('errors.noConversation')
    }
    return e.status === 404 ? t('errors.gone') : t('errors.failed')
  }

  /** One sharing write; its answer replaces the dialog's artifact and the viewer's, and none means the caller lost their view. */
  const run = async (
    where: ErrorPlace,
    key: string,
    call: () => Promise<ArtifactDto | undefined>,
    linksChange = false
  ) => {
    if (busy) return
    setBusy(key)
    setError(null)
    setConfirm(null)
    try {
      const next = await call()
      if (!next) {
        void mutate(artifactKey)
        onClose()
        return
      }
      setCurrent(next)
      void mutate(artifactKey, next, { revalidate: false })
      if (linksChange) void list.mutate()
    } catch (e) {
      setError({ where, message: refusal(e) })
      // An artifact gone meanwhile, or one the caller can no longer view, is read again.
      if (e instanceof ApiError && e.status === 404) void mutate(artifactKey)
    } finally {
      setBusy(null)
    }
  }

  const addTo = (principal: ArtifactPrincipal) =>
    run('people', 'add', () => setArtifactAccess(current.id, { principal, role: addRole }))
  const changeRole = (entry: ArtifactAccessEntry, role: ArtifactGrantRole) =>
    run('people', entry.key, () => setArtifactAccess(current.id, { principal: principalOf(entry), role }))
  const remove = (key: string) => run('people', key, () => removeArtifactAccess(current.id, key))
  const transfer = (key: string, userId: string) =>
    run('people', key, () => transferArtifactOwnership(current.id, userId))
  const applyAccess = (next: GeneralAccess) =>
    run('access', 'general', () => setArtifactGeneralAccess(current.id, next), true)
  const setEditorsCanShare = (enabled: boolean) =>
    run('settings', 'editors', () => setArtifactEditorsCanShare(current.id, enabled))

  /** A tier from the menu: going public and narrowing are confirmed first (§6.4, §8.3). */
  const pickTier = (tier: ArtifactGeneralAccessTier) => {
    const next: GeneralAccess = {
      tier,
      role: tier === 'restricted' || general.tier === 'restricted' ? 'viewer' : general.role,
      listed: tier === 'organization' ? (general.tier === 'organization' ? general.listed : true) : false
    }
    setError(null)
    if (tier === 'link' || narrowsAccess(general.tier, tier)) setConfirm({ kind: 'access', next })
    else void applyAccess(next)
  }

  const roleChoices = [
    { value: 'viewer' as const, label: t('role.viewer') },
    { value: 'editor' as const, label: t('role.editor') }
  ]
  const tierLabel = (tier: ArtifactGeneralAccessTier): string => {
    switch (tier) {
      case 'restricted':
        return t('tier.restricted')
      case 'conversation':
        return t('tier.conversation', { place })
      case 'organization':
        return t('tier.organization', { org: orgName })
      case 'link':
        return t('tier.link')
    }
  }
  const tierHint = (tier: ArtifactGeneralAccessTier): string => {
    switch (tier) {
      case 'restricted':
        return t('tierHint.restricted')
      case 'conversation':
        return t('tierHint.conversation')
      case 'organization':
        return t('tierHint.organization', { org: orgName })
      case 'link':
        return t('tierHint.link')
    }
  }
  const tierIcon = (tier: ArtifactGeneralAccessTier): string =>
    tier === 'restricted'
      ? 'lock'
      : tier === 'conversation'
        ? 'messages-square'
        : tier === 'organization'
          ? 'building'
          : 'globe'
  /** Who loses access when general access narrows from `from` to `to`. */
  const loseMessage = (from: ArtifactGeneralAccessTier, to: ArtifactGeneralAccessTier): string | null => {
    if (from === 'conversation' && to === 'restricted') return t('confirm.lose.conversationToRestricted', { place })
    if (from === 'organization' && to === 'restricted')
      return t('confirm.lose.organizationToRestricted', { org: orgName })
    if (from === 'organization' && to === 'conversation')
      return t('confirm.lose.organizationToConversation', { org: orgName, place })
    if (from === 'link' && to === 'restricted') return t('confirm.lose.linkToRestricted')
    if (from === 'link' && to === 'conversation') return t('confirm.lose.linkToConversation', { place })
    if (from === 'link' && to === 'organization') return t('confirm.lose.linkToOrganization', { org: orgName })
    return null
  }

  const personName = (person: ArtifactPerson): string => {
    const member = person.userId ? memberById.get(person.userId) : undefined
    if (member) return memberDisplayName(member)
    if (person.displayName || person.email) return (person.displayName || person.email)!
    if (person.platform) return t('platformUser', { platform: providerName(person.platform) })
    return t('unknownCreator')
  }
  const personMark = (person: ArtifactPerson) => {
    const member = person.userId ? memberById.get(person.userId) : undefined
    return member ? (
      <ShareAvatar member={member} account={false} size={32} fontSize={12} />
    ) : (
      <GroupMark icon={person.userId ? 'user' : 'message-circle'} size={32} />
    )
  }

  /** An entry as a row of the list. */
  const describe = (
    entry: ArtifactAccessEntry
  ): { name: string; detail: string | null; mark: ReactNode; self: boolean } => {
    const { principal } = entry
    switch (principal.kind) {
      case 'identity': {
        if (!principal.identity.startsWith('user:'))
          return {
            name: principal.identity,
            detail: t('notLinked'),
            mark: <GroupMark icon="message-circle" size={32} />,
            self: false
          }
        const self = principal.person.userId !== null && principal.person.userId === me?.userId
        const name = personName(principal.person)
        return {
          name: self ? t('you', { name }) : name,
          detail: principal.person.email,
          mark: personMark(principal.person),
          self
        }
      }
      case 'organization':
        return {
          name: t('organization', { org: orgName }),
          detail: t('group'),
          mark: <GroupMark icon="building" size={32} />,
          self: false
        }
      case 'conversation':
        return {
          name: t('conversation', { place: providerName(principal.provider) }),
          detail: sharing.conversation?.scopeId === principal.scopeId ? t('conversationHint') : t('group'),
          mark: <GroupMark icon="messages-square" size={32} />,
          self: false
        }
      case 'agentEditors':
        return {
          name: t('agentEditors', { agent: principal.agentName ?? t('deletedAgent') }),
          detail: t('agentEditorsHint'),
          mark: <GroupMark icon="bot" size={32} />,
          self: false
        }
    }
  }

  const owner = sharing.owner
  const ownerRow = owner ? (
    <PersonRow
      key="owner"
      testId="owner"
      name={current.viewerIsOwner ? t('you', { name: personName(owner) }) : personName(owner)}
      detail={owner.userId ? owner.email : t('notLinked')}
      mark={personMark(owner)}
      end={<span className={ROLE_TEXT}>{t('owner')}</span>}
    />
  ) : (
    <PersonRow
      key="owner"
      testId="owner"
      name={t('orgOwners')}
      detail={t('orgOwnersHint')}
      mark={<GroupMark icon="shield" size={32} />}
      end={<span className={ROLE_TEXT}>{t('owner')}</span>}
    />
  )

  // The add field offers what is not on the list yet: members, the organization, and the recorded conversation.
  const listed = new Set(sharing.entries.map((entry) => entry.key))
  if (owner?.userId) listed.add(principalKey({ kind: 'identity', identity: `user:${owner.userId}` }))
  const addOptions: AddOption[] = canShare
    ? [
        ...members
          .filter((m) => !listed.has(principalKey({ kind: 'identity', identity: `user:${m.userId}` })))
          .map(memberOption),
        ...(!listed.has('organization')
          ? [
              {
                principal: { kind: 'organization' as const },
                label: t('organization', { org: orgName }),
                detail: t('group'),
                mark: <GroupMark icon="building" />
              }
            ]
          : []),
        ...(sharing.conversation && !listed.has(principalKey({ kind: 'conversation', ...sharing.conversation }))
          ? [
              {
                principal: { kind: 'conversation' as const, ...sharing.conversation },
                label: t('conversation', { place }),
                detail: t('conversationHint'),
                mark: <GroupMark icon="messages-square" />
              }
            ]
          : [])
      ]
    : []

  const entryRow = (entry: ArtifactAccessEntry) => {
    const { name, detail, mark, self } = describe(entry)
    const target = permissions.transferOwnership ? transferTargetOf(entry, memberIds) : null
    const actions: ShareMenuAction[] = [
      ...(target
        ? [
            {
              key: 'transfer',
              label: t('transfer'),
              onSelect: () => setConfirm({ kind: 'transfer', key: entry.key, userId: target, name })
            }
          ]
        : []),
      {
        key: 'remove',
        label: t('remove'),
        danger: true,
        onSelect: () => setConfirm({ kind: 'remove', key: entry.key, principal: principalOf(entry), name, self })
      }
    ]
    const roleLabel = entry.role === 'editor' ? t('role.editor') : t('role.viewer')
    const pending = confirm && confirm.kind !== 'access' && confirm.key === entry.key ? confirm : null
    return (
      <PersonRow
        key={entry.key}
        testId={entry.key}
        name={name}
        detail={detail}
        mark={mark}
        end={
          canShare ? (
            <ShareMenu
              label={t('roleOf', { name })}
              value={entry.role}
              choices={roleChoices}
              actions={actions}
              busy={busy === entry.key}
              testId="role"
              onPick={(role) => void changeRole(entry, role)}
            />
          ) : (
            <span className={ROLE_TEXT}>{roleLabel}</span>
          )
        }
      >
        {pending ? (
          <ConfirmBox
            kind={pending.kind}
            confirmLabel={pending.kind === 'remove' ? t('confirm.removeAction') : t('confirm.transferAction')}
            onCancel={() => setConfirm(null)}
            onConfirm={() =>
              pending.kind === 'remove' ? void remove(pending.key) : void transfer(pending.key, pending.userId)
            }
          >
            <p className={`m-0 ${HINT}`}>
              {pending.kind === 'transfer'
                ? current.viewerIsOwner
                  ? t('confirm.transfer', { name: pending.name })
                  : t('confirm.transferOther', { name: pending.name })
                : pending.self
                  ? t('confirm.removeSelf')
                  : t('confirm.remove', { name: pending.name })}
            </p>
          </ConfirmBox>
        ) : null}
      </PersonRow>
    )
  }

  const accessConfirm =
    confirm?.kind === 'access'
      ? (() => {
          const { next } = confirm
          const lose = narrowsAccess(general.tier, next.tier) ? loseMessage(general.tier, next.tier) : null
          const goingPublic = next.tier === 'link'
          return (
            <ConfirmBox
              kind={goingPublic ? 'public' : 'narrow'}
              confirmLabel={goingPublic ? t('confirm.goPublic') : t('confirm.narrow')}
              primary={goingPublic}
              onCancel={() => setConfirm(null)}
              onConfirm={() => void applyAccess(next)}
            >
              {goingPublic ? (
                <PublicNotice>
                  <span>{t('confirm.recall')}</span>
                  <span data-artifact-share-latest-notice="">{t('confirm.latest')}</span>
                </PublicNotice>
              ) : (
                <div className={`flex flex-col gap-1 ${HINT}`}>
                  {lose ? <p className="m-0">{lose}</p> : null}
                  {general.tier === 'link' ? <p className="m-0">{t('confirm.linkStops')}</p> : null}
                </div>
              )}
            </ConfirmBox>
          )
        })()
      : null

  const consoleAddress = new URL(orgPath(artifactPath(current.id)), window.location.origin).href
  const address = copyLinkAddress(general.tier, list.data, consoleAddress, window.location.origin)
  const errorAt = (where: ErrorPlace) =>
    error?.where === where ? (
      <div role="alert" className={ERROR}>
        {error.message}
      </div>
    ) : null

  return (
    <Scrim onEscape={onClose}>
      <div
        className="modal max-w-[560px]"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-artifact-share-dialog=""
        data-share-editable={canShare ? 'true' : 'false'}
      >
        <div className="modalhead">
          <span id={titleId} className="min-w-0 flex-1 truncate font-sans text-[18px] font-semibold leading-normal">
            {t('title', { title: current.title })}
          </span>
          <button type="button" className="iconbtn" aria-label={t('close')} title={t('close')} onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="modalbody flex flex-col gap-5">
          {canShare ? (
            <AddPeople
              options={addOptions}
              listed={listed}
              role={addRole}
              busy={busy !== null}
              onRole={setAddRole}
              onPick={(principal) => void addTo(principal)}
            />
          ) : (
            <p data-artifact-share-readonly="" className={`m-0 ${HINT}`}>
              {t('readOnly')}
            </p>
          )}
          <section className="flex flex-col gap-1" aria-labelledby={`${titleId}-people`}>
            <div id={`${titleId}-people`} className={SECTION_TITLE}>
              {t('peopleWithAccess')}
            </div>
            <ul className="m-0 flex list-none flex-col p-0" aria-labelledby={`${titleId}-people`}>
              {ownerRow}
              {sharing.entries.map(entryRow)}
            </ul>
            {errorAt('people')}
          </section>
          <section
            className="flex flex-col gap-2"
            aria-labelledby={`${titleId}-access`}
            data-share-general={general.tier}
          >
            <div id={`${titleId}-access`} className={SECTION_TITLE}>
              {t('generalAccess')}
            </div>
            <div className="flex min-h-11 min-w-0 items-start gap-3">
              <GroupMark icon={tierIcon(general.tier)} size={32} />
              <div className="min-w-0 flex-1">
                {canShare ? (
                  <ShareMenu
                    label={t('generalAccess')}
                    value={general.tier}
                    choices={generalAccessTiers(sharing).map((tier) => ({ value: tier, label: tierLabel(tier) }))}
                    busy={busy === 'general'}
                    strong
                    align="start"
                    width={280}
                    testId="tier"
                    onPick={pickTier}
                  />
                ) : (
                  <div className="truncate font-sans text-[14px] font-semibold leading-normal text-(--text-primary)">
                    {tierLabel(general.tier)}
                  </div>
                )}
                <div className="font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                  {tierHint(general.tier)}
                </div>
              </div>
              {general.tier !== 'restricted' ? (
                canShare ? (
                  <ShareMenu
                    label={t('tierRole')}
                    value={general.role}
                    choices={roleChoices}
                    testId="tier-role"
                    onPick={(role) => void applyAccess({ ...general, role })}
                  />
                ) : (
                  <span className={`${ROLE_TEXT} pt-[6px]`}>
                    {general.role === 'editor' ? t('role.editor') : t('role.viewer')}
                  </span>
                )
              ) : null}
            </div>
            {general.tier === 'organization' && canShare ? (
              <div className="flex items-center gap-3 pl-11" data-artifact-share-listed="">
                <div className="min-w-0 flex-1">
                  <div className="font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
                    {t('listed')}
                  </div>
                  <div className="font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                    {t('listedHint')}
                  </div>
                </div>
                <Toggle
                  size="sm"
                  checked={general.listed}
                  disabled={busy !== null}
                  ariaLabel={t('listed')}
                  onChange={(listed) => void applyAccess({ ...general, listed })}
                />
              </div>
            ) : null}
            {accessConfirm}
            {errorAt('access')}
          </section>
          {canShare ? (
            <section className="flex flex-col gap-2 border-t border-(--border-subtle) pt-4">
              <div className="flex items-center gap-3" data-artifact-share-editors="">
                <Icon name="settings" size={16} color="var(--text-tertiary)" className="flex-none" />
                <div className="min-w-0 flex-1">
                  <div className="font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
                    {t('editorsCanShare')}
                  </div>
                  {!permissions.setEditorsCanShare ? (
                    <div className="font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                      {t('editorsCanShareOwner')}
                    </div>
                  ) : null}
                </div>
                {busy === 'editors' ? <Spinner size={12} /> : null}
                <Toggle
                  size="sm"
                  checked={sharing.editorsCanShare}
                  disabled={!permissions.setEditorsCanShare || busy !== null}
                  ariaLabel={t('editorsCanShare')}
                  onChange={(enabled) => void setEditorsCanShare(enabled)}
                />
              </div>
              {errorAt('settings')}
            </section>
          ) : null}
          {list.data ? (
            <ArtifactRevisionLinks
              artifactId={current.id}
              shares={list.data}
              viewer={viewer}
              canShare={canShare}
              revision={revision}
              orgName={orgName}
              defaultOpen={!newest}
              onShares={(change) => void list.mutate((shares) => change(shares), { revalidate: false })}
            />
          ) : list.error ? (
            <div role="alert" className={ERROR}>
              {t('listFailed')}
            </div>
          ) : null}
          {manualCopy && address ? <ManualCopy link={address} /> : null}
          {general.tier === 'link' && !address && (list.data || list.error) ? (
            <div role="alert" className={ERROR}>
              {t('linkUnavailable')}
            </div>
          ) : null}
        </div>
        <div className="modalfoot">
          <Button
            variant="secondary"
            disabled={!address}
            className="flex-none"
            onClick={() => (address ? void copy(address) : undefined)}
          >
            <Icon name={copied ? 'check' : 'link'} size={15} />
            {copied ? t('copied') : t('copyLink')}
          </Button>
          <div className="flex-1" />
          <Button variant="primary" onClick={onClose}>
            {t('done')}
          </Button>
        </div>
      </div>
    </Scrim>
  )
}

/** One row of People with access; `inherited` greys an entry that comes from a folder and names it (§6.4). */
function PersonRow({
  testId,
  name,
  detail,
  mark,
  end,
  inherited,
  children
}: {
  testId: string
  name: string
  detail: string | null
  mark: ReactNode
  end: ReactNode
  inherited?: string
  children?: ReactNode
}) {
  const t = useTranslations('Artifacts.share')
  return (
    <li data-share-entry={testId} className="flex flex-col gap-2 py-[6px]">
      <div className={`flex min-h-11 items-center gap-3 ${inherited ? 'opacity-60' : ''}`}>
        {mark}
        <span className="min-w-0 flex-1">
          <span className="block truncate font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
            {name}
          </span>
          {inherited || detail ? (
            <span className="block truncate font-sans text-[11.5px] leading-normal text-(--text-tertiary)">
              {inherited ? t('inherited', { folder: inherited }) : detail}
            </span>
          ) : null}
        </span>
        {end}
      </div>
      {children}
    </li>
  )
}

function ConfirmBox({
  kind,
  confirmLabel,
  primary = false,
  onCancel,
  onConfirm,
  children
}: {
  kind: string
  confirmLabel: string
  primary?: boolean
  onCancel: () => void
  onConfirm: () => void
  children: ReactNode
}) {
  const t = useTranslations('Artifacts.share')
  return (
    <div data-artifact-share-confirm={kind} className="flex flex-col gap-2 rounded-md bg-(--surface-sunken) px-3 py-2">
      {children}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="xs" onClick={onCancel}>
          {t('confirm.cancel')}
        </Button>
        <Button variant={primary ? 'primary' : 'danger'} size="xs" onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </div>
  )
}
