'use client'

// The Artifacts page's folder dialogs (artifacts.md §6.1 rules 10 to 12, §15): create, rename, delete, and Move to… with its warning.
import { useMemo, useState } from 'react'
import useSWRInfinite from 'swr/infinite'
import { useTranslations } from 'next-intl'
import { isCodeHostProvider } from '@agentconnect.md/protocol/code-host'
import { Button, Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { ConfirmationDialog } from '@/components/console/ConfirmationDialog'
import {
  ApiError,
  createArtifactFolder,
  deleteArtifactFolder,
  listArtifactFolders,
  memberDisplayName,
  moveArtifact,
  moveArtifactFolder,
  renameArtifactFolder
} from '@/lib/api'
import type { ArtifactFolderDto, ArtifactFolderPageDto, ArtifactLostAccess } from '@/lib/artifact'
import {
  ARTIFACT_TITLE_MAX,
  moveDestinations,
  moveRefusalOf,
  type MoveItem,
  type MoveRefusal
} from '@/lib/artifacts-page'
import { CODE_HOST_PROJECTION } from '@/lib/code-hosts'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { platformLabel } from '@/lib/platform-labels'
import { consoleKeys } from '@/lib/swr-keys'
import { DialogError, DialogFrame } from './ArtifactManageDialogs'

/** The refusal a folder dialog shows. */
function useFolderRefusal(): (error: unknown) => string {
  const t = useTranslations('Artifacts.folders.errors')
  return (error) => {
    if (!(error instanceof ApiError)) return t('failed')
    if (error.code === 'ARTIFACT_FOLDER_ADD_FORBIDDEN') return t('addForbidden')
    if (error.code === 'ARTIFACT_FOLDER_DELETE_FORBIDDEN') return t('deleteForbidden')
    if (error.code === 'ARTIFACT_FOLDER_TOO_DEEP') return t('tooDeep')
    if (error.status === 403) return t('forbidden')
    if (error.status === 404) return t('gone')
    return t('failed')
  }
}

/** A folder name field in a dialog, shared by New folder and Rename. */
function FolderNameDialog({
  title,
  initial,
  action,
  busyLabel,
  testId,
  onSave,
  onClose
}: {
  title: string
  initial: string
  action: string
  busyLabel: string
  testId: string
  onSave: (name: string) => Promise<void>
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.folders')
  const refusal = useFolderRefusal()
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const next = name.trim()
  const ready = next !== '' && next !== initial
  const save = async () => {
    if (busy || !ready) return
    setBusy(true)
    setError(null)
    try {
      await onSave(next)
      onClose()
    } catch (e) {
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <DialogFrame
      title={title}
      busy={busy}
      onClose={onClose}
      testId={testId}
      footer={
        <>
          <div className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button disabled={busy || !ready} onClick={() => void save()}>
            {busy ? busyLabel : action}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <label className="fld">
          <span className="fldlbl">{t('nameLabel')}</span>
          <input
            className="inp"
            value={name}
            maxLength={ARTIFACT_TITLE_MAX}
            autoFocus
            disabled={busy}
            data-folder-name=""
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      </form>
      <DialogError message={error} />
    </DialogFrame>
  )
}

/** New folder, at the caller's top level or in the open folder (rule 10). */
export function CreateFolderDialog({
  parentId,
  onDone,
  onClose
}: {
  parentId: string | null
  onDone: (folder: ArtifactFolderDto) => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.folders')
  return (
    <FolderNameDialog
      title={t('create.title')}
      initial=""
      action={t('create.action')}
      busyLabel={t('create.creating')}
      testId="create-folder"
      onSave={async (name) => onDone(await createArtifactFolder({ name, parentId }))}
      onClose={onClose}
    />
  )
}

export function RenameFolderDialog({
  folder,
  onDone,
  onClose
}: {
  folder: Pick<ArtifactFolderDto, 'id' | 'name'>
  onDone: (folder: ArtifactFolderDto) => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.folders')
  return (
    <FolderNameDialog
      title={t('rename.title')}
      initial={folder.name}
      action={t('rename.action')}
      busyLabel={t('rename.saving')}
      testId="rename-folder"
      onSave={async (name) => onDone(await renameArtifactFolder(folder.id, name))}
      onClose={onClose}
    />
  )
}

/** Deletes only the folder: with no trash, what is in it goes back to its owners' top level (§15). */
export function DeleteFolderDialog({
  folder,
  onDone,
  onClose
}: {
  folder: Pick<ArtifactFolderDto, 'id' | 'name'>
  onDone: () => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.folders')
  const refusal = useFolderRefusal()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await deleteArtifactFolder(folder.id)
      onDone()
      onClose()
    } catch (e) {
      // Already gone is the outcome asked for.
      if (e instanceof ApiError && e.status === 404) {
        onDone()
        onClose()
        return
      }
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ConfirmationDialog
      title={t('delete.title', { name: folder.name })}
      confirmLabel={t('delete.confirm')}
      busy={busy}
      busyLabel={t('delete.deleting')}
      error={error}
      destructive
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      <span data-artifact-dialog="delete-folder">{t('delete.body')}</span>
    </ConfirmationDialog>
  )
}

const FOLDER_PAGE = 100

/** Every folder the caller can view, by name, a page at a time, for the Move to… picker. */
function useAllFolders() {
  const { activeOrg } = useOrgs()
  const read = useSWRInfinite<ArtifactFolderPageDto>(
    (_index, previous: ArtifactFolderPageDto | null) =>
      previous && !previous.nextCursor
        ? null
        : consoleKeys.artifactFolders(activeOrg?.id, '', '', previous?.nextCursor ?? ''),
    async ([, orgId, , , , cursor]: readonly [string, string, string, string, string, string]) =>
      listArtifactFolders({}, { orgId, limit: FOLDER_PAGE, ...(cursor ? { cursor } : {}) }),
    { revalidateOnFocus: false, revalidateFirstPage: false }
  )
  const folders = useMemo(() => (read.data ?? []).flatMap((page) => page.folders), [read.data])
  const more = Boolean(read.data?.at(-1)?.nextCursor)
  const loading = read.data === undefined && read.error === undefined
  return { folders, more, loading, failed: read.error !== undefined, loadMore: () => void read.setSize(read.size + 1) }
}

/** What is being moved, with the words its dialog shows. */
export type MoveSubject = MoveItem & { title: string; viewerIsOwner: boolean }

type Destination = { id: string | null; name: string }
type Step = { kind: 'pick' } | { kind: 'checking' } | { kind: 'warn'; lost: ArtifactLostAccess[] } | { kind: 'moving' }

/** Move to…: folders the person can add to and the top level; a dry run first says who loses access, and a refusal says which end is missing (rule 11). */
export function MoveDialog({ item, onDone, onClose }: { item: MoveSubject; onDone: () => void; onClose: () => void }) {
  const t = useTranslations('Artifacts.folders')
  const all = useAllFolders()
  const lostName = useLostAccessName()
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Destination | null>(null)
  const [step, setStep] = useState<Step>({ kind: 'pick' })
  const [refused, setRefused] = useState<MoveRefusal | null>(null)
  const here = item.kind === 'artifact' ? item.folderId : item.parentId
  const q = query.trim().toLowerCase()
  const destinations = moveDestinations(all.folders, item).filter(
    (folder) => !q || folder.name.toLowerCase().includes(q)
  )
  const top: Destination = { id: null, name: item.viewerIsOwner ? t('move.topMine') : t('move.topOwner') }
  const busy = step.kind === 'checking' || step.kind === 'moving'

  const call = (to: Destination, dryRun: boolean) =>
    item.kind === 'artifact'
      ? moveArtifact(item.id, { folderId: to.id, dryRun })
      : moveArtifactFolder(item.id, { parentId: to.id, dryRun })

  const move = async (to: Destination) => {
    setStep({ kind: 'moving' })
    try {
      await call(to, false)
      onDone()
      onClose()
    } catch (e) {
      setRefused(moveRefusalOf(e))
      setStep({ kind: 'pick' })
    }
  }

  /** The dry run first: no one losing access moves at once, anyone else is named before moving. */
  const check = async () => {
    if (!picked || busy) return
    setRefused(null)
    setStep({ kind: 'checking' })
    try {
      const dry = await call(picked, true)
      if (dry.losesAccess.length > 0) setStep({ kind: 'warn', lost: dry.losesAccess })
      else await move(picked)
    } catch (e) {
      setRefused(moveRefusalOf(e))
      setStep({ kind: 'pick' })
    }
  }

  const option = (to: Destination, path: string | null, testId: string) => {
    const selected = picked?.id === to.id && picked !== null
    return (
      <li key={testId}>
        <button
          type="button"
          role="option"
          aria-selected={selected}
          data-move-destination={testId}
          disabled={busy || step.kind === 'warn'}
          className={`flex w-full items-center gap-3 rounded-md border px-3 py-2 text-left transition-colors ${
            selected
              ? 'border-(--border-strong) bg-(--surface-hover)'
              : 'border-transparent bg-transparent hover:bg-(--surface-hover)'
          }`}
          onClick={() => {
            setRefused(null)
            setPicked(to)
          }}
        >
          <Icon name={to.id === null ? 'house' : 'folder'} size={16} color="var(--text-tertiary)" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
              {to.name}
            </span>
            {path ? (
              <span className="block truncate font-sans text-[11.5px] leading-normal text-(--text-tertiary)">
                {path}
              </span>
            ) : null}
          </span>
          {selected ? <Icon name="check" size={14} color="var(--brand)" /> : null}
        </button>
      </li>
    )
  }

  return (
    <DialogFrame
      title={t('move.title', { title: item.title })}
      busy={busy}
      onClose={onClose}
      testId="move"
      footer={
        <>
          <div className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          {step.kind === 'warn' && picked ? (
            <span className="flex" data-move-confirm="">
              <Button variant="danger" onClick={() => void move(picked)}>
                {t('move.confirm')}
              </Button>
            </span>
          ) : (
            <span className="flex" data-move-submit="">
              <Button disabled={!picked || busy} onClick={() => void check()}>
                {busy ? t('move.moving') : t('move.action')}
              </Button>
            </span>
          )}
        </>
      }
    >
      {step.kind === 'warn' && picked ? (
        <div data-move-warning="" className="flex flex-col gap-2">
          <p className="m-0 font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
            {t('move.losesAccess', { name: picked.name })}
          </p>
          <ul className="m-0 flex list-none flex-col gap-1 rounded-md bg-(--surface-sunken) px-3 py-2">
            {step.lost.map((lost, index) => (
              <li
                key={`${lost.folder.id}-${lost.source}-${index}`}
                data-move-lost={lost.source}
                className="font-sans text-[12.5px] leading-normal text-(--text-secondary)"
              >
                {t('move.lostLine', {
                  who: lostName(lost),
                  role: lost.role === 'editor' ? t('move.editor') : t('move.viewer'),
                  folder: lost.folder.name
                })}
              </li>
            ))}
          </ul>
          <Button variant="ghost" size="xs" className="self-start" onClick={() => setStep({ kind: 'pick' })}>
            {t('move.back')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <input
            className="inp"
            value={query}
            placeholder={t('move.search')}
            aria-label={t('move.search')}
            disabled={busy}
            onChange={(e) => setQuery(e.target.value)}
          />
          <ul
            role="listbox"
            aria-label={t('move.destinations')}
            className="m-0 flex max-h-[320px] list-none flex-col gap-[2px] overflow-y-auto p-0"
          >
            {here !== null && !q ? option(top, null, 'top') : null}
            {destinations.map((folder) =>
              option(
                { id: folder.id, name: folder.name },
                folder.path.length > 0 ? folder.path.map((above) => above.name).join(' / ') : null,
                folder.id
              )
            )}
          </ul>
          {all.loading ? (
            <div className="flex justify-center py-2" aria-busy="true">
              <Spinner size={16} />
            </div>
          ) : all.failed ? (
            <DialogError message={t('move.loadFailed')} />
          ) : destinations.length === 0 && (here === null || q) ? (
            <p className="m-0 font-sans text-[12.5px] leading-normal text-(--text-tertiary)">{t('move.none')}</p>
          ) : null}
          {all.more ? (
            <button type="button" className="lnk self-center text-[12px]" onClick={all.loadMore}>
              {t('move.more')}
            </button>
          ) : null}
        </div>
      )}
      {refused ? (
        <div data-move-refused={refused}>
          <DialogError message={t(`move.refused.${refused}`)} />
        </div>
      ) : null}
    </DialogFrame>
  )
}

/** Who a lost grant names: a person or group on a folder's list, the folder's general access, or its owner. */
function useLostAccessName(): (lost: ArtifactLostAccess) => string {
  const t = useTranslations('Artifacts.folders.move')
  const tShare = useTranslations('Artifacts.share')
  const { activeOrg } = useOrgs()
  const { members } = useConsoleData()
  const org = activeOrg?.name || activeOrg?.slug || ''
  const provider = (id: string) =>
    platformLabel(id)?.name || (isCodeHostProvider(id) ? CODE_HOST_PROJECTION[id].label : id)
  return (lost) => {
    if (lost.source === 'generalAccess') {
      if (lost.tier === 'organization') return tShare('tier.organization', { org })
      if (lost.tier === 'link') return tShare('tier.link')
      return t('conversationTier')
    }
    const principal = lost.principal
    if (!principal) return t('someone')
    let name: string
    switch (principal.kind) {
      case 'identity': {
        const member = principal.person.userId ? members.find((m) => m.userId === principal.person.userId) : undefined
        name = member
          ? memberDisplayName(member)
          : principal.person.displayName || principal.person.email || principal.identity
        break
      }
      case 'organization':
        name = tShare('organization', { org })
        break
      case 'conversation':
        name = tShare('conversation', { place: provider(principal.provider) })
        break
      case 'agentEditors':
        name = tShare('agentEditors', { agent: principal.agentName ?? tShare('deletedAgent') })
        break
    }
    return lost.source === 'owner' ? t('folderOwner', { name }) : name
  }
}
