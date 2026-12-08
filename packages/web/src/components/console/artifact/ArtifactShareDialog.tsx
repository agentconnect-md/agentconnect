'use client'

// The Share dialog (artifacts.md §6.4): People with access, general access, Copy link, the editors-can-share switch and the links listed apart; folders use it too.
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
  getArtifactFolder,
  listArtifactShares,
  memberDisplayName,
  removeArtifactAccess,
  removeArtifactFolderAccess,
  setArtifactAccess,
  setArtifactEditorsCanShare,
  setArtifactFolderAccess,
  setArtifactFolderEditorsCanShare,
  setArtifactFolderGeneralAccess,
  setArtifactGeneralAccess,
  transferArtifactFolderOwnership,
  transferArtifactOwnership
} from '@/lib/api'
import {
  artifactPath,
  type ArtifactAccessEntry,
  type ArtifactDto,
  type ArtifactFolderDto,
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
  generalAccessHeldByFolder,
  generalAccessTiers,
  inheritedFrom,
  lowersInherited,
  narrowsAccess,
  NOTHING_INHERITED,
  principalKey,
  principalOf,
  shareRows,
  transferTargetOf,
  type InheritedEntry,
  type ShareViewer
} from '@/lib/artifact-share'
import { ARTIFACT_CHANGED, artifactFolderPath } from '@/lib/artifacts-page'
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
export type SharedArtifact = Pick<
  ArtifactDto,
  'id' | 'title' | 'permissions' | 'role' | 'sharing' | 'viewerIsOwner' | 'folder'
>
/** What it reads of a folder (artifacts.md §6.1 rule 8). */
export type SharedFolder = Pick<
  ArtifactFolderDto,
  'id' | 'name' | 'path' | 'permissions' | 'role' | 'sharing' | 'viewerIsOwner'
>
type Subject = { kind: 'artifact'; value: SharedArtifact } | { kind: 'folder'; value: SharedFolder }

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
    <ShareDialogContent
      subject={{ kind: 'artifact', value: artifact }}
      revision={revision}
      newest={newest}
      onClose={onClose}
    />,
    document.body
  )
}

/** The same dialog for a folder: what is in it gets what it gives (rule 9); it has no links of its own yet. */
export function FolderShareDialog({ folder, onClose }: { folder: SharedFolder; onClose: () => void }) {
  return createPortal(
    <ShareDialogContent subject={{ kind: 'folder', value: folder }} revision={0} newest onClose={onClose} />,
    document.body
  )
}

/** The folders above one, nearest first, read for what they give the item (rule 9); empty while unread or unreadable. */
function useFolderChain(folderId: string | null): ArtifactFolderDto[] {
  const { activeOrg } = useOrgs()
  const read = useSWR(
    folderId ? consoleKeys.artifactFolderChain(activeOrg?.id, folderId) : null,
    async ([, , , id]) => {
      const nearest = await getArtifactFolder(id)
      // The path stops below the first folder the viewer cannot see, so every folder in it can be read.
      const above = await Promise.all([...nearest.path].reverse().map((ref) => getArtifactFolder(ref.id)))
      return [nearest, ...above]
    },
    { revalidateOnFocus: false }
  )
  return read.data ?? EMPTY_CHAIN
}
const EMPTY_CHAIN: ArtifactFolderDto[] = []

type GeneralAccess = ArtifactSharing['generalAccess']
type Confirm =
  | { kind: 'remove'; key: string; principal: ArtifactPrincipal; name: string; self: boolean }
  | { kind: 'transfer'; key: string; userId: string; name: string }
  | { kind: 'access'; next: GeneralAccess }
type ErrorPlace = 'people' | 'access' | 'settings'
/** A role a folder gives, which the person tried to lower here (rule 9): `general` or an entry's key, and the folder. */
type Held = { key: string; folder: string }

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
  subject,
  revision,
  newest,
  onClose
}: {
  subject: Subject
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
  const [current, setCurrent] = useState<Subject>(subject)
  const item = current.value
  const isArtifact = current.kind === 'artifact'
  const title = current.kind === 'artifact' ? current.value.title : current.value.name
  const { sharing, permissions } = item
  const canShare = permissions.share
  const general = sharing.generalAccess
  const place = sharing.conversation ? providerName(sharing.conversation.provider) : ''
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<{ where: ErrorPlace; message: string } | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [held, setHeld] = useState<Held | null>(null)
  const [addRole, setAddRole] = useState<ArtifactGrantRole>('viewer')
  const [manualCopy, setManualCopy] = useState(false)
  const { copied, copy } = useCopy(() => setManualCopy(true))

  // A folder has no links of its own yet; its public page comes with Anyone with the link on folders.
  const sharesKey = isArtifact ? consoleKeys.artifactShares(activeOrg?.id, item.id) : null
  const list = useSWR(sharesKey, ([, , , id]) => listArtifactShares(id), { revalidateOnFocus: false })
  const cacheKey = isArtifact
    ? consoleKeys.artifact(activeOrg?.id, item.id)
    : consoleKeys.artifactFolder(activeOrg?.id, item.id)
  const chain = useFolderChain(
    current.kind === 'artifact' ? (current.value.folder?.id ?? null) : (current.value.path.at(-1)?.id ?? null)
  )
  const inherited = useMemo(() => (chain.length > 0 ? inheritedFrom(chain) : NOTHING_INHERITED), [chain])

  const memberById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members])
  const memberIds = useMemo(() => new Set(members.map((m) => m.userId)), [members])
  const viewer: ShareViewer | null =
    current.kind === 'artifact' ? { artifact: current.value, userId: me?.userId ?? null } : null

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
    return e.status === 404 ? (isArtifact ? t('errors.gone') : t('errors.folderGone')) : t('errors.failed')
  }

  /** One sharing write; its answer replaces the dialog's object and the cached one, and none means the caller lost their view. */
  const run = async (where: ErrorPlace, key: string, call: () => Promise<Subject | undefined>, linksChange = false) => {
    if (busy) return
    setBusy(key)
    setError(null)
    setConfirm(null)
    setHeld(null)
    try {
      const next = await call()
      if (!next) {
        void mutate(cacheKey)
        onClose()
        return
      }
      setCurrent(next)
      void mutate(cacheKey, next.value, { revalidate: false })
      if (linksChange && isArtifact) void list.mutate()
    } catch (e) {
      setError({ where, message: refusal(e) })
      // An object gone meanwhile, or one the caller can no longer view, is read again.
      if (e instanceof ApiError && e.status === 404) void mutate(cacheKey)
    } finally {
      setBusy(null)
    }
  }

  // Each write goes to the artifact's route or the folder's, which answer the same way (§4.1).
  const asArtifact = (next: ArtifactDto | undefined): Subject | undefined => next && { kind: 'artifact', value: next }
  const asFolder = (next: ArtifactFolderDto | undefined): Subject | undefined => next && { kind: 'folder', value: next }
  const writeAccess = (input: { principal: ArtifactPrincipal; role: ArtifactGrantRole }) =>
    isArtifact
      ? setArtifactAccess(item.id, input).then(asArtifact)
      : setArtifactFolderAccess(item.id, input).then(asFolder)
  const addTo = (principal: ArtifactPrincipal) => run('people', 'add', () => writeAccess({ principal, role: addRole }))
  const changeRole = (entry: ArtifactAccessEntry, role: ArtifactGrantRole) =>
    run('people', entry.key, () => writeAccess({ principal: principalOf(entry), role }))
  const remove = (key: string) =>
    run('people', key, () =>
      isArtifact
        ? removeArtifactAccess(item.id, key).then(asArtifact)
        : removeArtifactFolderAccess(item.id, key).then(asFolder)
    )
  const transfer = (key: string, userId: string) =>
    run('people', key, () =>
      isArtifact
        ? transferArtifactOwnership(item.id, userId).then(asArtifact)
        : transferArtifactFolderOwnership(item.id, userId).then(asFolder)
    )
  const applyAccess = (next: GeneralAccess) =>
    run(
      'access',
      'general',
      () =>
        isArtifact
          ? setArtifactGeneralAccess(item.id, next).then(asArtifact)
          : setArtifactFolderGeneralAccess(item.id, next).then(asFolder),
      true
    )
  const setEditorsCanShare = (enabled: boolean) =>
    run('settings', 'editors', () =>
      isArtifact
        ? setArtifactEditorsCanShare(item.id, enabled).then(asArtifact)
        : setArtifactFolderEditorsCanShare(item.id, enabled).then(asFolder)
    )

  /** Lowering what a folder gives changes nothing here, so the dialog says where to change it (rule 9). */
  const heldByFolder = (next: GeneralAccess): boolean => {
    const from = inherited.generalAccess
    if (!from || !generalAccessHeldByFolder(general, next, from)) return false
    setConfirm(null)
    setHeld({ key: 'general', folder: from.folder.name })
    return true
  }

  /** A tier from the menu: going public and narrowing are confirmed first (§6.4, §8.3). */
  const pickTier = (tier: ArtifactGeneralAccessTier) => {
    const next: GeneralAccess = {
      tier,
      role: tier === 'restricted' || general.tier === 'restricted' ? 'viewer' : general.role,
      listed: tier === 'organization' ? (general.tier === 'organization' ? general.listed : true) : false
    }
    setError(null)
    setHeld(null)
    if (heldByFolder(next)) return
    if (tier === 'link' || narrowsAccess(general.tier, tier)) setConfirm({ kind: 'access', next })
    else void applyAccess(next)
  }
  const pickTierRole = (role: ArtifactGrantRole) => {
    setHeld(null)
    if (!heldByFolder({ ...general, role })) void applyAccess({ ...general, role })
  }
  /** A role picked on a row a folder gives: higher goes on the list here, lower only on the folder (rule 9). */
  const pickInherited = (from: InheritedEntry, role: ArtifactGrantRole) => {
    setError(null)
    setHeld(null)
    if (role === from.role) return
    if (lowersInherited(role, from)) setHeld({ key: from.key, folder: from.folder.name })
    else void changeRole(from, role)
  }

  const roleChoices = [
    { value: 'viewer' as const, label: t('role.viewer') },
    { value: 'editor' as const, label: t('role.editor') }
  ]
  const tierLabel = (tier: ArtifactGeneralAccessTier, conversation = sharing.conversation): string => {
    switch (tier) {
      case 'restricted':
        return t('tier.restricted')
      case 'conversation':
        return t('tier.conversation', { place: conversation ? providerName(conversation.provider) : place })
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
      name={item.viewerIsOwner ? t('you', { name: personName(owner) }) : personName(owner)}
      detail={owner.userId ? owner.email : t('notLinked')}
      mark={personMark(owner)}
      end={<span className={ROLE_TEXT}>{t('owner')}</span>}
    />
  ) : (
    <PersonRow
      key="owner"
      testId="owner"
      name={t('orgOwners')}
      detail={isArtifact ? t('orgOwnersHint') : t('orgOwnersHintFolder')}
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
                ? item.viewerIsOwner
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

  const heldNote = (key: string) =>
    held?.key === key ? (
      <p role="status" data-share-held-by-folder={key} className={`m-0 ${HINT}`}>
        {t('changeOnFolder', { folder: held.folder })}
      </p>
    ) : null

  /** A row a folder gives, greyed with the folder's name; its role can be raised here but not lowered (§6.4). */
  const inheritedRow = (from: InheritedEntry) => {
    const { name, detail, mark } = describe({ key: from.key, principal: from.principal, role: from.role })
    return (
      <PersonRow
        key={from.key}
        testId={from.key}
        name={name}
        detail={detail}
        mark={mark}
        inherited={from.folder.name}
        end={
          canShare ? (
            <ShareMenu
              label={t('roleOf', { name })}
              value={from.role}
              choices={roleChoices}
              busy={busy === from.key}
              testId="role"
              onPick={(role) => pickInherited(from, role)}
            />
          ) : (
            <span className={ROLE_TEXT}>{from.role === 'editor' ? t('role.editor') : t('role.viewer')}</span>
          )
        }
      >
        {heldNote(from.key)}
      </PersonRow>
    )
  }
  const ownerKey = owner?.userId ? principalKey({ kind: 'identity', identity: `user:${owner.userId}` }) : null
  const rows = shareRows(sharing.entries, inherited, ownerKey)
  const fromFolder = inherited.generalAccess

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

  const consoleAddress = new URL(
    orgPath(isArtifact ? artifactPath(item.id) : artifactFolderPath(item.id)),
    window.location.origin
  ).href
  const address = isArtifact
    ? copyLinkAddress(general.tier, list.data, consoleAddress, window.location.origin)
    : consoleAddress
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
        data-share-kind={current.kind}
        data-share-editable={canShare ? 'true' : 'false'}
      >
        <div className="modalhead">
          <span id={titleId} className="min-w-0 flex-1 truncate font-sans text-[18px] font-semibold leading-normal">
            {t('title', { title })}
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
              {rows.map((row) => (row.kind === 'own' ? entryRow(row.entry) : inheritedRow(row.inherited)))}
            </ul>
            {!isArtifact ? (
              <p data-share-folder-hint="" className="m-0 font-sans text-[12px] leading-normal text-(--text-tertiary)">
                {t('folderHint')}
              </p>
            ) : null}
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
                    choices={generalAccessTiers(sharing, { link: isArtifact }).map((tier) => ({
                      value: tier,
                      label: tierLabel(tier)
                    }))}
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
                    onPick={pickTierRole}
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
            {fromFolder ? (
              <div data-share-inherited-general={fromFolder.tier} className="flex min-h-11 min-w-0 items-center gap-3">
                <span className="flex min-w-0 flex-1 items-center gap-3 opacity-60">
                  <GroupMark icon={tierIcon(fromFolder.tier)} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
                      {tierLabel(fromFolder.tier, fromFolder.conversation)}
                    </span>
                    <span className="block truncate font-sans text-[11.5px] leading-normal text-(--text-tertiary)">
                      {t('inherited', { folder: fromFolder.folder.name })}
                    </span>
                  </span>
                </span>
                <span className={ROLE_TEXT}>{fromFolder.role === 'editor' ? t('role.editor') : t('role.viewer')}</span>
              </div>
            ) : null}
            {heldNote('general')}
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
          {list.data && viewer ? (
            <ArtifactRevisionLinks
              artifactId={item.id}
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
      <div className="flex min-h-11 items-center gap-3">
        {/* Greyed, but its role menu stays readable. */}
        <span
          data-share-inherited={inherited ? '' : undefined}
          className={`flex min-w-0 flex-1 items-center gap-3 ${inherited ? 'opacity-60' : ''}`}
        >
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
