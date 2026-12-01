'use client'

// The Share dialog (artifacts.md §6.3, §8.3, §11.3): the link it gives, then the artifact's other live links and older links.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import useSWR from 'swr'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { Scrim } from '@/components/console/Scrim'
import {
  ApiError,
  createArtifactShare,
  listArtifactShares,
  resetArtifactShare,
  revokeArtifactShare,
  updateArtifactShare
} from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { useProfile } from '@/lib/profile'
import { consoleKeys } from '@/lib/swr-keys'
import { platformLabel } from '@/lib/platform-labels'
import type { ArtifactDto, ArtifactShareAudience, ArtifactShareDto, ArtifactSharePerson } from '@/lib/artifact'
import {
  ARTIFACT_REVISION_NOT_READY,
  ARTIFACT_SHARE_FORBIDDEN,
  ARTIFACT_SHARE_LEGACY,
  canResetShare,
  canSharePublicly,
  canTurnOffShare,
  defaultShareTarget,
  groupShares,
  shareLink,
  shareRequest,
  turnedOffShare,
  upsertShare,
  type ShareTarget,
  type ShareViewer
} from '@/lib/artifact-share'

export function ArtifactShareDialog({
  artifact,
  revision,
  newest,
  onClose
}: {
  artifact: Pick<ArtifactDto, 'id' | 'title' | 'viewerIsOwner'>
  /** The revision the viewer shows. */
  revision: number
  /** Whether that is the newest revision, so the dialog gives the artifact's latest link. */
  newest: boolean
  onClose: () => void
}) {
  // Escape the dock's and header's stacking contexts.
  return createPortal(
    <ShareDialogContent artifact={artifact} revision={revision} newest={newest} onClose={onClose} />,
    document.body
  )
}

type Pending = { kind: 'public' | 'off' | 'reset'; shareId: string } | null

const SECTION_TITLE = 'font-sans text-[14px] font-semibold leading-normal text-(--text-primary)'
const HINT = 'font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)'
const ERROR = 'font-sans text-[12px] font-normal leading-normal text-(--status-error)'

function ShareDialogContent({
  artifact,
  revision,
  newest,
  onClose
}: {
  artifact: Pick<ArtifactDto, 'id' | 'title' | 'viewerIsOwner'>
  revision: number
  newest: boolean
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.share')
  const format = useFormatter()
  const titleId = useId()
  const { activeOrg, myRole } = useOrgs()
  const { me } = useProfile()
  const orgName = activeOrg?.name || activeOrg?.slug || ''
  const viewer: ShareViewer = { artifact, role: myRole, userId: me?.userId ?? null }
  // A 403 on going `public` settles it even when the role read beforehand said otherwise.
  const [publicRefused, setPublicRefused] = useState(false)
  const publicAllowed = canSharePublicly(viewer) && !publicRefused
  const [target, setTarget] = useState<ShareTarget>(() => defaultShareTarget(revision, newest))
  const [audience, setAudience] = useState<ArtifactShareAudience>('org')
  const [creating, setCreating] = useState(false)
  const [alreadyOn, setAlreadyOn] = useState<ArtifactShareAudience | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<Pending>(null)
  const [busyShare, setBusyShare] = useState<string | null>(null)
  const [rowError, setRowError] = useState<{ shareId: string; message: string } | null>(null)
  const [manualCopy, setManualCopy] = useState<string | null>(null)

  const key = consoleKeys.artifactShares(activeOrg?.id, artifact.id)
  const list = useSWR(key, ([, , , id]) => listArtifactShares(id), { revalidateOnFocus: false })
  const groups = groupShares(list.data ?? [], target)
  const current = groups.target?.live ? groups.target : null

  const refusal = (e: unknown): string => {
    if (e instanceof ApiError && e.code === ARTIFACT_SHARE_FORBIDDEN) return t('forbidden')
    if (e instanceof ApiError && e.code === ARTIFACT_REVISION_NOT_READY) return t('notReady')
    if (e instanceof ApiError && e.code === ARTIFACT_SHARE_LEGACY) return t('legacyReset')
    if (e instanceof ApiError && e.status === 404) return t('gone')
    return t('failed')
  }
  // A link that changed under the dialog (turned off elsewhere, or its revision aged out) is read again.
  const settleRefusal = (e: unknown) => {
    if (e instanceof ApiError && e.status === 404) void list.mutate()
  }

  const switchTarget = (next: ShareTarget) => {
    setTarget(next)
    setAlreadyOn(null)
    setError(null)
    setPending(null)
  }

  const share = async () => {
    if (creating) return
    setCreating(true)
    setError(null)
    setAlreadyOn(null)
    try {
      const { turnedOn, ...link } = await createArtifactShare(artifact.id, shareRequest(target, audience))
      if (!turnedOn) setAlreadyOn(link.audience)
      void list.mutate((shares) => upsertShare(shares, link), { revalidate: false })
    } catch (e) {
      if (e instanceof ApiError && e.code === ARTIFACT_SHARE_FORBIDDEN && audience === 'public') {
        setPublicRefused(true)
        setAudience('org')
      }
      setError(refusal(e))
      settleRefusal(e)
    } finally {
      setCreating(false)
    }
  }

  const runOn = async (link: ArtifactShareDto, run: () => Promise<void>) => {
    setPending(null)
    setBusyShare(link.id)
    setRowError(null)
    try {
      await run()
    } catch (e) {
      if (e instanceof ApiError && e.code === ARTIFACT_SHARE_FORBIDDEN) setPublicRefused(true)
      setRowError({ shareId: link.id, message: refusal(e) })
      settleRefusal(e)
    } finally {
      setBusyShare(null)
    }
  }
  const changeAudience = (link: ArtifactShareDto, next: ArtifactShareAudience) =>
    runOn(link, async () => {
      const updated = await updateArtifactShare(artifact.id, link.id, next)
      setAlreadyOn(null)
      void list.mutate((shares) => upsertShare(shares, updated), { revalidate: false })
    })
  const turnOff = (link: ArtifactShareDto) =>
    runOn(link, async () => {
      await revokeArtifactShare(artifact.id, link.id)
      setAlreadyOn(null)
      void list.mutate((shares) => turnedOffShare(shares, link, new Date().toISOString()), { revalidate: false })
    })
  const reset = (link: ArtifactShareDto) =>
    runOn(link, async () => {
      const updated = await resetArtifactShare(artifact.id, link.id)
      void list.mutate((shares) => upsertShare(shares, updated), { revalidate: false })
    })

  const audienceLabel = (value: ArtifactShareAudience) =>
    value === 'public' ? t('audience.public') : t('audience.org', { org: orgName })
  const personOf = (by: ArtifactSharePerson): string => {
    if (by.userId && by.userId === me?.userId) return t('you')
    if (by.displayName || by.email) return (by.displayName || by.email)!
    if (by.platform) return platformLabel(by.platform)?.name ?? by.platform
    return t('unknownCreator')
  }
  const kindLabel = (link: ArtifactShareDto) =>
    link.kind === 'latest' ? t('kind.latest') : t('kind.revision', { number: link.revision ?? 0 })
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium' })

  // §8.3: before a link goes `public`, copies can't be recalled; a latest link also shows every later revision.
  const publicNotices = (kind: ShareTarget['kind']) => (
    <PublicNotice>
      <span className="block">{kind === 'latest' ? t('recallNoticeLatest') : t('recallNotice')}</span>
      {kind === 'latest' ? (
        <span className="mt-1 block" data-artifact-share-latest-notice="">
          {t('latestNotice')}
        </span>
      ) : null}
    </PublicNotice>
  )

  const confirmBox = (link: ArtifactShareDto) => {
    if (pending?.shareId !== link.id) return null
    const body =
      pending.kind === 'public'
        ? publicNotices(link.kind)
        : pending.kind === 'reset'
          ? t('resetConfirm')
          : link.legacy
            ? t('turnOffLegacyConfirm')
            : t('turnOffConfirm')
    const confirmLabel =
      pending.kind === 'public' ? t('makePublic') : pending.kind === 'reset' ? t('reset') : t('turnOff')
    const run = () =>
      pending.kind === 'public'
        ? void changeAudience(link, 'public')
        : pending.kind === 'reset'
          ? void reset(link)
          : void turnOff(link)
    return (
      <div
        data-artifact-share-confirm={pending.kind}
        className="flex flex-col gap-2 rounded-md bg-(--surface-sunken) px-3 py-2"
      >
        {pending.kind === 'public' ? body : <p className={`m-0 ${HINT}`}>{body}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="xs" onClick={() => setPending(null)}>
            {t('cancel')}
          </Button>
          <Button variant={pending.kind === 'public' ? 'primary' : 'danger'} size="xs" onClick={run}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    )
  }
  const rowAlert = (link: ArtifactShareDto) =>
    rowError?.shareId === link.id ? (
      <div role="alert" className={ERROR}>
        {rowError.message}
      </div>
    ) : null

  const manageButtons = (link: ArtifactShareDto) => {
    const busy = busyShare === link.id
    return (
      <>
        {busy ? <Spinner size={14} /> : null}
        {canResetShare(viewer, link) ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={() => setPending({ kind: 'reset', shareId: link.id })}
          >
            {t('reset')}
          </Button>
        ) : null}
        {canTurnOffShare(viewer, link) ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={busy}
            className="text-(--status-error)"
            onClick={() => setPending({ kind: 'off', shareId: link.id })}
          >
            {t('turnOff')}
          </Button>
        ) : null}
      </>
    )
  }

  const choice = (value: ArtifactShareAudience, icon: string, description: string, disabled: boolean) => (
    <button
      key={value}
      type="button"
      role="radio"
      aria-checked={audience === value}
      disabled={disabled || creating}
      data-share-audience={value}
      className={`flex w-full items-center gap-3 rounded-[10px] border px-4 py-3 text-left transition-colors ${
        audience === value
          ? 'border-(--border-strong) bg-(--surface-hover)'
          : 'border-(--border-default) bg-(--surface-card) hover:border-(--border-strong)'
      } disabled:cursor-default ${disabled ? 'opacity-60 hover:border-(--border-default)' : 'cursor-pointer'}`}
      onClick={() => {
        setAudience(value)
        setError(null)
      }}
    >
      <span className="flex h-9 w-9 flex-none items-center justify-center rounded-full bg-(--surface-card) shadow-(--shadow-xs)">
        <Icon name={icon} size={17} color="var(--text-secondary)" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-sans text-[14px] font-semibold leading-normal text-(--text-primary)">
          {audienceLabel(value)}
        </span>
        <span className="mt-[2px] block font-sans text-[13px] font-normal leading-normal text-(--text-secondary)">
          {description}
        </span>
      </span>
      {audience === value ? <Icon name="check" size={15} color="var(--text-secondary)" /> : null}
    </button>
  )

  // The live link: its address, who can open it, and turning it off or resetting it.
  const liveLink = (link: ArtifactShareDto) => {
    const address = shareLink(link, window.location.origin)
    const busy = busyShare === link.id
    const segment = (value: ArtifactShareAudience, icon: string) => (
      <button
        key={value}
        type="button"
        role="radio"
        aria-checked={link.audience === value}
        disabled={!publicAllowed || busy}
        data-share-link-audience={value}
        className={`flex min-w-0 flex-1 items-center justify-center gap-[6px] rounded-md px-3 py-[6px] font-sans text-[12.5px] font-medium leading-normal transition-colors disabled:cursor-default ${
          link.audience === value
            ? 'bg-(--surface-card) text-(--text-primary) shadow-(--shadow-xs)'
            : 'text-(--text-secondary) enabled:hover:text-(--text-primary)'
        }`}
        onClick={() => {
          if (link.audience === value) return
          if (value === 'public') setPending({ kind: 'public', shareId: link.id })
          else void changeAudience(link, value)
        }}
      >
        <Icon name={icon} size={14} />
        <span className="truncate">{audienceLabel(value)}</span>
      </button>
    )
    return (
      <div data-artifact-share-live={link.id} className="flex flex-col gap-3">
        {address ? <LinkField link={address} /> : null}
        {alreadyOn ? <div className={HINT}>{t('alreadyOn', { audience: audienceLabel(alreadyOn) })}</div> : null}
        <div className="flex flex-col gap-[6px]">
          <div id={`${titleId}-audience`} className="font-sans text-[12.5px] font-medium leading-normal">
            {t('audienceLabel')}
          </div>
          <div
            role="radiogroup"
            aria-labelledby={`${titleId}-audience`}
            className="flex gap-1 rounded-lg bg-(--surface-sunken) p-1"
          >
            {segment('org', 'users')}
            {segment('public', 'globe')}
          </div>
          {!publicAllowed ? (
            <div data-artifact-share-locked="" className="font-sans text-[12px] leading-normal text-(--text-tertiary)">
              {t('audienceLocked')}
            </div>
          ) : null}
        </div>
        {confirmBox(link)}
        {rowAlert(link)}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 truncate font-sans text-[12px] leading-normal text-(--text-tertiary)">
            {t('enabledMeta', { by: personOf(link.enabledBy), date: date(link.updatedAt) })}
          </span>
          <span className="flex flex-none items-center gap-2">{manageButtons(link)}</span>
        </div>
      </div>
    )
  }

  // No live link yet, or an off one: choose who can open it, then Share turns it on.
  const offLink = (
    <div className="flex flex-col gap-2">
      <div role="radiogroup" aria-labelledby={`${titleId}-target`} className="flex flex-col gap-2">
        {choice('org', 'users', t('audience.orgHint', { org: orgName }), false)}
        {choice('public', 'globe', publicAllowed ? t('audience.publicHint') : t('publicNotAllowed'), !publicAllowed)}
      </div>
      {audience === 'public' ? publicNotices(target.kind) : null}
      {groups.target ? (
        <div data-artifact-share-same-address="" className={HINT}>
          {t('sameAddress')}
        </div>
      ) : null}
      {error ? (
        <div role="alert" className={ERROR}>
          {error}
        </div>
      ) : null}
      <div className="flex justify-end">
        <Button variant="primary" disabled={creating || list.isLoading} onClick={() => void share()}>
          {creating ? <Spinner size={15} /> : <Icon name="link" size={15} />}
          {audience === 'public' ? t('sharePublic') : t('share')}
        </Button>
      </div>
    </div>
  )

  return (
    <Scrim onEscape={onClose}>
      <div
        className="modal max-w-[560px]"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-artifact-share-dialog=""
        data-share-target={target.kind}
      >
        <div className="modalhead">
          <span id={titleId} className="min-w-0 flex-1 truncate font-sans text-[18px] font-semibold leading-normal">
            {t('title', { title: artifact.title })}
          </span>
          <button type="button" className="iconbtn" aria-label={t('close')} title={t('close')} onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="modalbody flex flex-col gap-5">
          <section className="flex flex-col gap-3" aria-labelledby={`${titleId}-target`}>
            <div>
              <div id={`${titleId}-target`} className={SECTION_TITLE}>
                {target.kind === 'latest' ? t('latestHeading') : t('revisionHeading', { number: target.revision })}
              </div>
              <div className={`mt-[2px] ${HINT}`}>
                {target.kind === 'latest'
                  ? t('latestHint', { number: revision })
                  : t('revisionHint', { number: target.revision })}
              </div>
              {newest ? (
                <button
                  type="button"
                  className="lnk mt-1 text-[12.5px]"
                  data-artifact-share-switch={target.kind === 'latest' ? 'revision' : 'latest'}
                  onClick={() =>
                    switchTarget(target.kind === 'latest' ? { kind: 'revision', revision } : { kind: 'latest' })
                  }
                >
                  {target.kind === 'latest' ? t('useRevision', { number: revision }) : t('useLatest')}
                </button>
              ) : null}
              {newest && target.kind === 'latest' ? (
                <div className="font-sans text-[12px] leading-normal text-(--text-tertiary)">
                  {t('useRevisionHint')}
                </div>
              ) : null}
            </div>
            {list.data === undefined && !list.error ? (
              <div className="flex justify-center py-4" aria-busy="true">
                <Spinner size={18} />
              </div>
            ) : current ? (
              liveLink(current)
            ) : (
              offLink
            )}
            {list.error ? (
              <div role="alert" className={ERROR}>
                {t('listFailed')}
              </div>
            ) : null}
          </section>
          {groups.others.length > 0 ? (
            <section className="flex flex-col gap-2" aria-labelledby={`${titleId}-others`}>
              <div id={`${titleId}-others`} className={SECTION_TITLE}>
                {t('otherLinks')}
              </div>
              <LinkList>
                {groups.others.map((link) => {
                  const address = shareLink(link, window.location.origin)
                  return (
                    <li key={link.id} data-artifact-share={link.id} className="flex flex-col gap-2 px-3 py-[10px]">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                        <LinkSummary
                          audience={link.audience}
                          title={`${kindLabel(link)} · ${audienceLabel(link.audience)}`}
                          tail={link.displayTail}
                          meta={t('enabledMeta', { by: personOf(link.enabledBy), date: date(link.updatedAt) })}
                        />
                        <div className="flex flex-none items-center gap-2">
                          {address ? <CopyButton link={address} onFail={() => setManualCopy(link.id)} /> : null}
                          {manageButtons(link)}
                        </div>
                      </div>
                      {address && manualCopy === link.id ? <ManualCopy link={address} /> : null}
                      {confirmBox(link)}
                      {rowAlert(link)}
                    </li>
                  )
                })}
              </LinkList>
            </section>
          ) : null}
          {groups.legacy.length > 0 ? (
            <section className="flex flex-col gap-2" aria-labelledby={`${titleId}-legacy`}>
              <div>
                <div id={`${titleId}-legacy`} className={SECTION_TITLE}>
                  {t('legacyLinks')}
                </div>
                <div className={`mt-[2px] ${HINT}`}>{t('legacyHint')}</div>
              </div>
              <LinkList>
                {groups.legacy.map((link) => (
                  <li
                    key={link.id}
                    data-artifact-share={link.id}
                    data-artifact-share-legacy=""
                    className="flex flex-col gap-2 px-3 py-[10px]"
                  >
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <LinkSummary
                        audience={link.audience}
                        title={`${kindLabel(link)} · ${audienceLabel(link.audience)}`}
                        tail={link.displayTail}
                        meta={t('createdMeta', { by: personOf(link.createdBy), date: date(link.createdAt) })}
                      />
                      <div className="flex flex-none items-center gap-2">{manageButtons(link)}</div>
                    </div>
                    {confirmBox(link)}
                    {rowAlert(link)}
                  </li>
                ))}
              </LinkList>
            </section>
          ) : null}
        </div>
      </div>
    </Scrim>
  )
}

function LinkList({ children }: { children: ReactNode }) {
  return (
    <ul className="m-0 flex list-none flex-col divide-y divide-(--border-subtle) rounded-[10px] border border-(--border-default) p-0">
      {children}
    </ul>
  )
}

function LinkSummary({
  audience,
  title,
  tail,
  meta
}: {
  audience: ArtifactShareAudience
  title: string
  tail: string
  meta: string
}) {
  return (
    <>
      <Icon
        name={audience === 'public' ? 'globe' : 'users'}
        size={16}
        color="var(--text-secondary)"
        className="flex-none"
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2 font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
          <span className="truncate">{title}</span>
          <span className="mono flex-none text-[11.5px] text-(--text-tertiary)">{tail}</span>
        </div>
        <div className="truncate font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">{meta}</div>
      </div>
    </>
  )
}

function PublicNotice({ children }: { children: ReactNode }) {
  return (
    <div
      role="note"
      data-artifact-share-recall=""
      className="flex items-start gap-2 rounded-md border border-(--border-subtle) bg-(--status-paused-soft) px-3 py-2 font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
    >
      <Icon name="triangle-exclamation-point" size={14} color="var(--amber-500)" className="mt-[2px] flex-none" />
      <span>{children}</span>
    </div>
  )
}

/** Copy to the clipboard, saying "Copied" for two seconds; `onFail` lets a field select its text instead. */
function useCopy(link: string, onFail?: () => void) {
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      setFailed(false)
    } catch {
      setFailed(true)
      onFail?.()
    }
  }
  return { copied, failed, copy }
}

/** The live link's address, which can be copied at any time. */
function LinkField({ link }: { link: string }) {
  const t = useTranslations('Artifacts.share')
  const input = useRef<HTMLInputElement | null>(null)
  const { copied, failed, copy } = useCopy(link, () => input.current?.select())
  return (
    <div data-artifact-share-link="" className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <input
          ref={input}
          className="inp min-w-0 flex-1 font-mono text-[12px]"
          aria-label={t('linkLabel')}
          value={link}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button variant="primary" onClick={() => void copy()}>
          <Icon name={copied ? 'check' : 'copy'} size={15} />
          {copied ? t('copied') : t('copy')}
        </Button>
      </div>
      {failed ? (
        <div role="alert" className="font-sans text-[12px] font-normal leading-normal text-(--text-secondary)">
          {t('copyFailed')}
        </div>
      ) : null}
    </div>
  )
}

/** A listed link's Copy; where the clipboard refuses, `onFail` shows the address to copy by hand. */
function CopyButton({ link, onFail }: { link: string; onFail: () => void }) {
  const t = useTranslations('Artifacts.share')
  const { copied, copy } = useCopy(link, onFail)
  return (
    <Button variant="secondary" size="xs" onClick={() => void copy()}>
      <Icon name={copied ? 'check' : 'copy'} size={13} />
      {copied ? t('copied') : t('copy')}
    </Button>
  )
}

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
