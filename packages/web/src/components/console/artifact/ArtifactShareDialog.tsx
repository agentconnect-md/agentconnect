'use client'

// The Share dialog (artifacts.md §6.4): People with access, general access and Copy link; folders use it too.
import { useId, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import useSWR, { useSWRConfig } from 'swr'
import { useTranslations } from 'next-intl'
import { isCodeHostProvider } from '@agentconnect.md/protocol/code-host'
import { Icon } from '@/components/ui'
import { Dialog } from '@/components/ui/Dialog'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import { ShareFooter } from '@/components/console/ShareFooter'
import { ShareAvatar } from '@/components/console/VisibilityField'
import {
  ApiError,
  getArtifactFolder,
  listArtifactFolderShares,
  listArtifactShares,
  memberDisplayName,
  removeArtifactAccess,
  removeArtifactFolderAccess,
  setArtifactAccess,
  setArtifactFolderAccess,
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
  folderCopyLinkAddress,
  generalAccessHeldByFolder,
  generalAccessTiers,
  inheritedFrom,
  lowersInherited,
  NOTHING_INHERITED,
  openedBy,
  principalKey,
  principalOf,
  shareRows,
  transferTargetOf,
  type InheritedEntry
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

export function ArtifactShareDialog({ artifact, onClose }: { artifact: SharedArtifact; onClose: () => void }) {
  // Escape the dock's and header's stacking contexts.
  return createPortal(
    <ShareDialogContent subject={{ kind: 'artifact', value: artifact }} onClose={onClose} />,
    document.body
  )
}

/** The same dialog for a folder: what is in it gets what it gives (rule 9), including its public link. */
export function FolderShareDialog({ folder, onClose }: { folder: SharedFolder; onClose: () => void }) {
  return createPortal(
    <ShareDialogContent subject={{ kind: 'folder', value: folder }} onClose={onClose} />,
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

/** A general access tier in the dialog's words; Anyone in the conversation names the conversation's platform. */
export function useTierLabel(): (
  tier: ArtifactGeneralAccessTier,
  conversation: ArtifactSharing['conversation']
) => string {
  const t = useTranslations('Artifacts.share')
  const { activeOrg } = useOrgs()
  const orgName = activeOrg?.name || activeOrg?.slug || ''
  return (tier, conversation) => {
    switch (tier) {
      case 'restricted':
        return t('tier.restricted')
      case 'conversation':
        return t('tier.conversation', { place: conversation ? providerName(conversation.provider) : '' })
      case 'organization':
        return t('tier.organization', { org: orgName })
      case 'link':
        return t('tier.link')
    }
  }
}

/** Who can open an artifact in the dialog's words: its general access, or a wider one a folder above gives. */
export function useAccessLabel(artifact: Pick<ArtifactDto, 'sharing' | 'folder'>): string {
  const tierLabel = useTierLabel()
  const chain = useFolderChain(artifact.folder?.id ?? null)
  const inherited = useMemo(() => (chain.length > 0 ? inheritedFrom(chain).generalAccess : null), [chain])
  const { tier, conversation } = openedBy(artifact.sharing, inherited)
  return tierLabel(tier, conversation)
}

type GeneralAccess = ArtifactSharing['generalAccess']
/** The three changes a person cannot undo themselves; everything else applies at once (D50). */
type Confirm =
  | { kind: 'public'; next: GeneralAccess }
  | { kind: 'transfer'; key: string; userId: string; name: string }
  | { kind: 'removeSelf'; key: string }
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

function ShareDialogContent({ subject, onClose }: { subject: Subject; onClose: () => void }) {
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
  const tierLabelOf = useTierLabel()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<{ where: ErrorPlace; message: string } | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [held, setHeld] = useState<Held | null>(null)
  const [addRole, setAddRole] = useState<ArtifactGrantRole>('viewer')
  const [manualCopy, setManualCopy] = useState(false)

  // An artifact's links; a folder has one, the public address Anyone with the link turns on (§15).
  const sharesKey = isArtifact ? consoleKeys.artifactShares(activeOrg?.id, item.id) : null
  const list = useSWR(sharesKey, ([, , , id]) => listArtifactShares(id), { revalidateOnFocus: false })
  const folderSharesKey = isArtifact ? null : consoleKeys.artifactFolderShares(activeOrg?.id, item.id)
  const folderLinks = useSWR(folderSharesKey, ([, , , id]) => listArtifactFolderShares(id), {
    revalidateOnFocus: false
  })
  const cacheKey = isArtifact
    ? consoleKeys.artifact(activeOrg?.id, item.id)
    : consoleKeys.artifactFolder(activeOrg?.id, item.id)
  const chain = useFolderChain(
    current.kind === 'artifact' ? (current.value.folder?.id ?? null) : (current.value.path.at(-1)?.id ?? null)
  )
  const inherited = useMemo(() => (chain.length > 0 ? inheritedFrom(chain) : NOTHING_INHERITED), [chain])

  const memberById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members])
  const memberIds = useMemo(() => new Set(members.map((m) => m.userId)), [members])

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
      if (linksChange) void (isArtifact ? list.mutate() : folderLinks.mutate())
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

  /** Lowering what a folder gives changes nothing here, so the dialog says where to change it (rule 9). */
  const heldByFolder = (next: GeneralAccess): boolean => {
    const from = inherited.generalAccess
    if (!from || !generalAccessHeldByFolder(general, next, from)) return false
    setConfirm(null)
    setHeld({ key: 'general', folder: from.folder.name })
    return true
  }

  /** A tier from the menu: only Anyone with the link asks first; narrowing applies at once (D50). */
  const pickTier = (tier: ArtifactGeneralAccessTier) => {
    const next: GeneralAccess = {
      tier,
      role: tier === 'restricted' || general.tier === 'restricted' ? 'viewer' : general.role,
      // D42: the organization tier is always on the Artifacts page.
      listed: tier === 'organization'
    }
    setError(null)
    setHeld(null)
    if (heldByFolder(next)) return
    if (tier === 'link') setConfirm({ kind: 'public', next })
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
  const tierLabel = (tier: ArtifactGeneralAccessTier, conversation = sharing.conversation): string =>
    tierLabelOf(tier, conversation)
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

  // The add field offers people not on the list yet; the organization and the conversation are General access choices (D44).
  const listed = new Set(sharing.entries.map((entry) => entry.key))
  if (owner?.userId) listed.add(principalKey({ kind: 'identity', identity: `user:${owner.userId}` }))
  const addOptions: AddOption[] = canShare
    ? members
        .filter((m) => !listed.has(principalKey({ kind: 'identity', identity: `user:${m.userId}` })))
        .map(memberOption)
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
        // Removing someone else applies at once; removing yourself asks first (D50).
        onSelect: () => (self ? setConfirm({ kind: 'removeSelf', key: entry.key }) : void remove(entry.key))
      }
    ]
    const roleLabel = entry.role === 'editor' ? t('role.editor') : t('role.viewer')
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
      />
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

  /** What each confirmation says, in one sentence (D50). */
  const asking = (
    ask: Confirm
  ): { title: string; body: string; action: string; destructive?: boolean; onConfirm: () => void } => {
    switch (ask.kind) {
      case 'public':
        return {
          title: t('confirm.public.title'),
          body: t('confirm.public.body'),
          action: t('confirm.public.action'),
          onConfirm: () => void applyAccess(ask.next)
        }
      case 'transfer':
        return {
          title: t('confirm.transfer.title', { name: ask.name }),
          body: item.viewerIsOwner ? t('confirm.transfer.body') : t('confirm.transfer.bodyOther'),
          action: t('confirm.transfer.action'),
          onConfirm: () => void transfer(ask.key, ask.userId)
        }
      case 'removeSelf':
        return {
          title: t('confirm.removeSelf.title'),
          body: isArtifact ? t('confirm.removeSelf.body') : t('confirm.removeSelf.bodyFolder'),
          action: t('confirm.removeSelf.action'),
          destructive: true,
          onConfirm: () => void remove(ask.key)
        }
    }
  }
  const asked = confirm ? asking(confirm) : null

  const consoleAddress = new URL(
    orgPath(isArtifact ? artifactPath(item.id) : artifactFolderPath(item.id)),
    window.location.origin
  ).href
  const address = isArtifact
    ? copyLinkAddress(general.tier, list.data, consoleAddress, window.location.origin)
    : folderCopyLinkAddress(general.tier, folderLinks.data, consoleAddress, window.location.origin)
  const linksRead = isArtifact ? list.data || list.error : folderLinks.data || folderLinks.error
  const errorAt = (where: ErrorPlace) =>
    error?.where === where ? (
      <div role="alert" className={ERROR}>
        {error.message}
      </div>
    ) : null

  return (
    <Dialog
      onClose={onClose}
      className="max-w-[560px]"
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
                  choices={generalAccessTiers(sharing).map((tier) => ({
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
          {errorAt('access')}
        </section>
        {list.error ? (
          <div role="alert" className={ERROR}>
            {t('listFailed')}
          </div>
        ) : null}
        {manualCopy && address ? <ManualCopy link={address} /> : null}
        {general.tier === 'link' && !address && linksRead ? (
          <div role="alert" className={ERROR}>
            {t('linkUnavailable')}
          </div>
        ) : null}
      </div>
      <ShareFooter
        link={address}
        labels={{ copyLink: t('copyLink'), copied: t('copied'), done: t('done') }}
        onCopyFailed={() => setManualCopy(true)}
        onDone={onClose}
      />
      {/* Stacked over the dialog: Escape and focus go to it first, then back here. */}
      {confirm && asked ? (
        <ConfirmationDialog
          title={asked.title}
          confirmLabel={asked.action}
          destructive={asked.destructive}
          onConfirm={asked.onConfirm}
          onClose={() => setConfirm(null)}
        >
          <span data-artifact-share-confirm={confirm.kind}>{asked.body}</span>
        </ConfirmationDialog>
      ) : null}
    </Dialog>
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

/** The address to select and copy by hand where the clipboard refuses. */
function ManualCopy({ link }: { link: string }) {
  const t = useTranslations('Artifacts.share')
  return (
    <div className="flex flex-col gap-1">
      <input
        className="inp w-full font-mono text-[12px]"
        aria-label={t('linkLabel')}
        value={link}
        readOnly
        autoFocus
        onFocus={(event) => event.currentTarget.select()}
      />
      <div role="alert" className="font-sans text-[12px] font-normal leading-normal text-(--text-secondary)">
        {t('copyFailed')}
      </div>
    </div>
  )
}
