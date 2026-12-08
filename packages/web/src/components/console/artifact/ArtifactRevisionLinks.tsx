'use client'

// The Share dialog's links listed apart (artifacts.md §8.3): links fixed to one revision, a members `latest` link made before D31, and older links.
import { useEffect, useId, useState, type ReactNode } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { ApiError, createArtifactShare, resetArtifactShare, revokeArtifactShare, updateArtifactShare } from '@/lib/api'
import { platformLabel } from '@/lib/platform-labels'
import type { ArtifactShareAudience, ArtifactShareDto, ArtifactSharePerson } from '@/lib/artifact'
import {
  ARTIFACT_REVISION_NOT_READY,
  ARTIFACT_SHARE_FORBIDDEN,
  ARTIFACT_SHARE_LEGACY,
  canResetShare,
  canTurnOffShare,
  linksApart,
  shareLink,
  turnedOffShare,
  upsertShare,
  type ShareViewer
} from '@/lib/artifact-share'

type Pending = { kind: 'off' | 'reset' | 'public'; shareId: string } | null
type Shares = readonly ArtifactShareDto[]

const HINT = 'font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)'
const ERROR = 'font-sans text-[12px] font-normal leading-normal text-(--status-error)'

export function ArtifactRevisionLinks({
  artifactId,
  shares,
  viewer,
  canShare,
  revision,
  orgName,
  defaultOpen,
  onShares
}: {
  artifactId: string
  shares: Shares
  viewer: ShareViewer
  /** Whether the caller may turn a link on (§6.1). */
  canShare: boolean
  /** The revision the viewer shows, which gets a new fixed link. */
  revision: number
  orgName: string
  defaultOpen: boolean
  /** Applies a change to the dialog's link list. */
  onShares: (change: (shares: Shares | undefined) => ArtifactShareDto[]) => void
}) {
  const t = useTranslations('Artifacts.share')
  const format = useFormatter()
  const sectionId = useId()
  const { fixed, legacy } = linksApart(shares)
  const [open, setOpen] = useState(defaultOpen)
  const [pending, setPending] = useState<Pending>(null)
  const [busyShare, setBusyShare] = useState<string | null>(null)
  const [rowError, setRowError] = useState<{ shareId: string; message: string } | null>(null)
  const [manualCopy, setManualCopy] = useState<string | null>(null)
  const [audience, setAudience] = useState<ArtifactShareAudience>('org')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const count = fixed.length + legacy.length
  const hasShownLink = fixed.some((s) => s.kind === 'revision' && s.revision === revision)
  const offerNew = canShare && !hasShownLink

  if (count === 0 && !offerNew) return null

  const refusal = (e: unknown): string => {
    if (e instanceof ApiError && e.code === ARTIFACT_SHARE_FORBIDDEN) return t('errors.forbidden')
    if (e instanceof ApiError && e.code === ARTIFACT_REVISION_NOT_READY) return t('errors.notReady')
    if (e instanceof ApiError && e.code === ARTIFACT_SHARE_LEGACY) return t('errors.legacyReset')
    if (e instanceof ApiError && e.status === 404) return t('errors.gone')
    return t('errors.failed')
  }

  const create = async () => {
    if (creating) return
    setCreating(true)
    setCreateError(null)
    try {
      const link = await createArtifactShare(artifactId, { revision, audience })
      onShares((list) => upsertShare(list, link))
    } catch (e) {
      setCreateError(refusal(e))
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
      setRowError({ shareId: link.id, message: refusal(e) })
    } finally {
      setBusyShare(null)
    }
  }
  const turnOff = (link: ArtifactShareDto) =>
    runOn(link, async () => {
      await revokeArtifactShare(artifactId, link.id)
      onShares((list) => turnedOffShare(list, link, new Date().toISOString()))
    })
  const reset = (link: ArtifactShareDto) =>
    runOn(link, async () => {
      const updated = await resetArtifactShare(artifactId, link.id)
      onShares((list) => upsertShare(list, updated))
    })
  const switchAudience = (link: ArtifactShareDto, next: ArtifactShareAudience) =>
    runOn(link, async () => {
      const updated = await updateArtifactShare(artifactId, link.id, next)
      onShares((list) => upsertShare(list, updated))
    })

  const audienceLabel = (value: ArtifactShareAudience) =>
    value === 'public' ? t('linkAudience.public') : t('linkAudience.org', { org: orgName })
  const personOf = (by: ArtifactSharePerson): string => {
    if (by.userId && by.userId === viewer.userId) return t('youAlone')
    if (by.displayName || by.email) return (by.displayName || by.email)!
    if (by.platform) return platformLabel(by.platform)?.name ?? by.platform
    return t('unknownCreator')
  }
  const kindLabel = (link: ArtifactShareDto) =>
    link.kind === 'latest' ? t('kind.latest') : t('kind.revision', { number: link.revision ?? 0 })
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium' })

  const confirmBox = (link: ArtifactShareDto) => {
    if (pending?.shareId !== link.id) return null
    // §8.3: before a revision link goes public, copies already downloaded can't be recalled.
    if (pending.kind === 'public')
      return (
        <div
          data-artifact-share-confirm="public"
          className="flex flex-col gap-2 rounded-md bg-(--surface-sunken) px-3 py-2"
        >
          <PublicNotice>{t('recallRevision')}</PublicNotice>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="xs" onClick={() => setPending(null)}>
              {t('confirm.cancel')}
            </Button>
            <Button variant="primary" size="xs" onClick={() => void switchAudience(link, 'public')}>
              {t('makePublic')}
            </Button>
          </div>
        </div>
      )
    const body =
      pending.kind === 'reset' ? t('resetConfirm') : link.legacy ? t('turnOffLegacyConfirm') : t('turnOffConfirm')
    return (
      <div
        data-artifact-share-confirm={pending.kind}
        className="flex flex-col gap-2 rounded-md bg-(--surface-sunken) px-3 py-2"
      >
        <p className={`m-0 ${HINT}`}>{body}</p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="xs" onClick={() => setPending(null)}>
            {t('confirm.cancel')}
          </Button>
          <Button
            variant="danger"
            size="xs"
            onClick={() => (pending.kind === 'reset' ? void reset(link) : void turnOff(link))}
          >
            {pending.kind === 'reset' ? t('reset') : t('turnOff')}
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
        {canShare && link.kind === 'revision' && !link.legacy ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={() =>
              link.audience === 'org'
                ? setPending({ kind: 'public', shareId: link.id })
                : void switchAudience(link, 'org')
            }
          >
            {link.audience === 'org' ? t('makePublic') : t('makeMembers')}
          </Button>
        ) : null}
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

  const segment = (value: ArtifactShareAudience, icon: string) => (
    <button
      key={value}
      type="button"
      role="radio"
      aria-checked={audience === value}
      disabled={creating}
      data-share-link-audience={value}
      className={`flex min-w-0 flex-1 items-center justify-center gap-[6px] rounded-md px-3 py-[6px] font-sans text-[12.5px] font-medium leading-normal transition-colors disabled:cursor-default ${
        audience === value
          ? 'bg-(--surface-card) text-(--text-primary) shadow-(--shadow-xs)'
          : 'text-(--text-secondary) enabled:hover:text-(--text-primary)'
      }`}
      onClick={() => {
        setAudience(value)
        setCreateError(null)
      }}
    >
      <Icon name={icon} size={14} />
      <span className="truncate">{audienceLabel(value)}</span>
    </button>
  )

  return (
    <section className="flex flex-col gap-2" data-artifact-share-fixed="" aria-labelledby={sectionId}>
      <button
        type="button"
        id={sectionId}
        aria-expanded={open}
        data-artifact-share-fixed-toggle=""
        className="-ml-2 inline-flex w-fit cursor-pointer items-center gap-[6px] rounded-md border-0 bg-transparent px-2 py-1 font-sans text-[13px] font-medium leading-normal text-(--text-secondary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none"
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="clock-arrow-left" size={14} />
        {t('fixedLinks', { count })}
        <Icon name="chevron-down" size={14} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open ? (
        <>
          <div className={HINT}>{t('fixedHint')}</div>
          {fixed.length > 0 ? (
            <LinkList>
              {fixed.map((link) => {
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
          ) : null}
          {offerNew ? (
            <div
              data-artifact-share-new-link=""
              className="flex flex-col gap-2 rounded-[10px] border border-(--border-default) px-3 py-[10px]"
            >
              <div>
                <div className="font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
                  {t('newLink', { number: revision })}
                </div>
                <div className="font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                  {t('newLinkHint', { number: revision })}
                </div>
              </div>
              <div
                role="radiogroup"
                aria-label={t('linkAudienceLabel')}
                className="flex gap-1 rounded-lg bg-(--surface-sunken) p-1"
              >
                {segment('org', 'users')}
                {segment('public', 'globe')}
              </div>
              {audience === 'public' ? <PublicNotice>{t('recallRevision')}</PublicNotice> : null}
              {createError ? (
                <div role="alert" className={ERROR}>
                  {createError}
                </div>
              ) : null}
              <div className="flex justify-end">
                <Button variant="secondary" size="sm" disabled={creating} onClick={() => void create()}>
                  {creating ? <Spinner size={13} /> : <Icon name="link" size={14} />}
                  {t('createLink')}
                </Button>
              </div>
            </div>
          ) : null}
          {legacy.length > 0 ? (
            <div className="flex flex-col gap-2" data-artifact-share-legacy-list="">
              <div>
                <div className="font-sans text-[13px] font-medium leading-normal text-(--text-primary)">
                  {t('legacyLinks')}
                </div>
                <div className={`mt-[2px] ${HINT}`}>{t('legacyHint')}</div>
              </div>
              <LinkList>
                {legacy.map((link) => (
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
            </div>
          ) : null}
        </>
      ) : null}
    </section>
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

/** The §8.3 notice before something becomes public. */
export function PublicNotice({ children }: { children: ReactNode }) {
  return (
    <div
      role="note"
      data-artifact-share-recall=""
      className="flex items-start gap-2 rounded-md border border-(--border-subtle) bg-(--status-paused-soft) px-3 py-2 font-sans text-[12.5px] font-normal leading-normal text-(--text-secondary)"
    >
      <Icon name="triangle-exclamation-point" size={14} color="var(--amber-500)" className="mt-[2px] flex-none" />
      <span className="flex min-w-0 flex-col gap-1">{children}</span>
    </div>
  )
}

/** Copy to the clipboard, saying "Copied" for two seconds; `onFail` lets the caller show the address to copy by hand. */
export function useCopy(onFail?: () => void) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  const copy = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
    } catch {
      onFail?.()
    }
  }
  return { copied, copy }
}

function CopyButton({ link, onFail }: { link: string; onFail: () => void }) {
  const t = useTranslations('Artifacts.share')
  const { copied, copy } = useCopy(onFail)
  return (
    <Button variant="secondary" size="xs" onClick={() => void copy(link)}>
      <Icon name={copied ? 'check' : 'copy'} size={13} />
      {copied ? t('copied') : t('copy')}
    </Button>
  )
}

/** The address to select and copy by hand where the clipboard refuses. */
export function ManualCopy({ link }: { link: string }) {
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
