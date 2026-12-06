'use client'

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Avatar, Button, Icon } from '@/components/ui'
import { SocialLoginMark } from '@/components/marks'
import { initialsFrom } from '@/lib/auth'
import {
  fetchMySocialAccount,
  createMySocialIdentityAuthorization,
  resolveMySocialConnectorId,
  unlinkMySocialIdentity,
  unlinkMyGithubRepoAccess,
  type MySocialAccountDto,
  type MySocialIdentityDto
} from '@/lib/api'
import {
  LogtoAccountError,
  accountErrorMessage,
  createSocialState,
  createSocialVerification,
  requestEmailVerification,
  verifyEmailCode,
  writeSocialLinkFlow,
  type SocialLinkFlow,
  type AccountNotice
} from '@/lib/logto-account'
import { rememberOwnershipProof, reusableOwnershipProof } from '@/lib/ownership-proof'
import {
  SOCIAL_LOGIN_CATALOG,
  socialLoginProviders,
  type SocialLoginProvider,
  type SocialLoginTarget
} from '@/lib/social-login-providers'

const byTarget = (account: MySocialAccountDto, target: string): MySocialIdentityDto | undefined =>
  account.identities.find((identity) => identity.target === target)

const targetName = (target: string): string =>
  SOCIAL_LOGIN_CATALOG.find((provider) => provider.target === target)?.name ?? target

/** Name the workspace the way its own members would. The `T…` id is a last
 *  resort — it is an id, not a name, and readers here manage their own accounts. */
const workspaceLabel = (workspace: NonNullable<MySocialIdentityDto['workspace']>): string =>
  workspace.name ?? (workspace.domain ? `${workspace.domain}.slack.com` : workspace.teamId)

/**
 * Height a row's identity cell reserves, so the row is the same height whether it
 * is still loading, unlinked, or linked — the card used to grow as the first fetch
 * landed. Two text lines fit inside the avatar; only Slack adds a third, since the
 * CP populates `workspace` for that target alone.
 */
const detailReserve = (provider: SocialLoginProvider): string => (provider.target === 'slack' ? 'min-h-12' : 'min-h-8')

/** The same bare mark the sign-in page uses, at the same size. The box stays
 *  fixed-width so three differently-shaped marks still line the names up; it
 *  carries no plate, which was making one row of a list look like a tile. */
function ProviderMark({ provider }: { provider: SocialLoginProvider }) {
  return (
    <span className="flex h-7 w-7 items-center justify-center">
      <SocialLoginMark target={provider.target} size={18} />
    </span>
  )
}

function UnlinkDialog({
  provider,
  onConfirm,
  onClose
}: {
  provider: SocialLoginProvider
  onConfirm: () => Promise<void>
  onClose: () => void
}) {
  const t = useTranslations('Profile.social')
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  const submit = async () => {
    setBusy(true)
    setError(undefined)
    try {
      await onConfirm()
    } catch (caught) {
      setError(accountErrorMessage(caught, { providerName: provider.name }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="scrim">
      <div className="modal max-w-[480px]" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modalhead">
          <span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] bg-(--brand-soft)">
            <Icon name="link-broken" size={16} color="var(--brand)" />
          </span>
          <span id={titleId} className="flex-1 font-sans text-[16px] font-semibold leading-normal">
            {t('unlinkTitle', { provider: provider.name })}
          </span>
          <button type="button" className="iconbtn" aria-label={t('close')} disabled={busy} onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="modalbody">
          <p className="font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-secondary)">
            {t('unlinkBody', { provider: provider.name })}
          </p>
          {error ? (
            <div className="mt-3 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)" role="alert">
              {error}
            </div>
          ) : null}
        </div>
        <div className="modalfoot">
          <div className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void submit()}>
            {busy ? t('unlinking') : t('unlink')}
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * Proves the caller still owns THIS account before its sign-in methods change.
 * Logto requires that proof whenever the account has a security verification
 * method, and it must be collected BEFORE the provider round trip — on return
 * the identity is saved straight away, with no UI left to ask in.
 */
function VerifyAccountDialog({
  provider,
  email,
  onVerified,
  onClose
}: {
  provider: SocialLoginProvider
  email?: string
  onVerified: (currentVerificationRecordId: string, expiresAt: string) => Promise<void>
  onClose: () => void
}) {
  const t = useTranslations('Profile.social')
  const titleId = useId()
  // Held together: the record is only reusable against the expiry Logto issued
  // with it, and that clock started when the code was sent.
  const [pending, setPending] = useState<{ verificationId: string; expiresAt: string }>()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  const submit = async () => {
    setBusy(true)
    setError(undefined)
    try {
      if (!email) {
        throw new LogtoAccountError(t('verifiedEmailRequired'), 0)
      }
      if (!pending) {
        setPending(await requestEmailVerification(email))
        return
      }
      if (!code.trim()) {
        setError(t('verificationCodeRequired'))
        return
      }
      await onVerified(await verifyEmailCode(email, pending.verificationId, code.trim()), pending.expiresAt)
    } catch (caught) {
      setError(accountErrorMessage(caught, { providerName: provider.name, operation: 'link' }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="scrim">
      <div className="modal max-w-[480px]" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modalhead">
          <span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] bg-(--brand-soft)">
            <Icon name="shield-check" size={16} color="var(--brand)" />
          </span>
          <span id={titleId} className="flex-1 font-sans text-[16px] font-semibold leading-normal">
            {t('linkTitle', { provider: provider.name })}
          </span>
          <button type="button" className="iconbtn" aria-label={t('close')} disabled={busy} onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="modalbody">
          <p className="font-sans text-[13.5px] font-normal leading-[1.6] text-(--text-secondary)">
            {pending
              ? t('verifyContinue', { email: email ?? t('yourEmail'), provider: provider.name })
              : t('verifyAccount', { email: email ?? t('yourEmail') })}
          </p>
          {pending ? (
            // A short code, not prose: centred, spaced and monospaced so the
            // digits read as a group. `.inp` is the wrong shape here — it spans
            // the dialog for a handful of characters, and it defines no focus
            // style, so it falls back to the browser's own ring.
            <div className="mt-4 flex justify-center">
              <input
                aria-label={t('verificationCode')}
                className="w-[190px] rounded-lg border border-(--border-default) bg-(--surface-card) px-3 py-2.5 text-center indent-[0.32em] font-mono text-[19px] font-medium tracking-[0.32em] text-(--text-primary) outline-none focus:border-(--border-strong) focus:shadow-(--focus-shadow)"
                value={code}
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                onChange={(event) => setCode(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void submit()
                }}
              />
            </div>
          ) : null}
          {error ? (
            <div className="mt-3 font-sans text-[12px] font-normal leading-[1.5] text-(--status-error)" role="alert">
              {error}
            </div>
          ) : null}
        </div>
        <div className="modalfoot">
          <div className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            {busy ? t('working') : pending ? t('continueTo', { provider: provider.name }) : t('sendCode')}
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * A secondary detail line that becomes a link when we can address the thing it
 * names. Falls back to plain text rather than a dead link — a provider that
 * gave us no handle (a GitHub identity with no login, a Slack workspace with no
 * domain) should still read normally.
 */
function ExternalLine({ href, mono = false, children }: { href?: string; mono?: boolean; children: ReactNode }) {
  const type = mono ? 'font-mono text-[11.5px]' : 'font-sans text-[11.5px]'
  const base = `block truncate ${type} font-normal leading-normal text-(--text-tertiary)`
  if (!href) return <div className={base}>{children}</div>
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={`${base} hover:text-(--text-secondary) hover:underline`}
    >
      {children}
    </a>
  )
}

function Notice({ notice }: { notice: AccountNotice }) {
  return (
    <div
      className="border-b border-(--border-subtle) px-4 py-2.5 font-sans text-[12.5px] font-normal leading-normal text-(--status-error)"
      role="status"
    >
      {notice.message}
    </div>
  )
}

export default function SocialSignInCard({
  mobile = false,
  notice,
  onNotice,
  autoAuthorize,
  onAutoAuthorizeHandled
}: {
  mobile?: boolean
  notice?: AccountNotice
  onNotice: (notice: AccountNotice) => void
  /** Continue an explicit upstream action through the same state-bound provider flow as the row button. */
  autoAuthorize?: { target: SocialLoginTarget; purpose: 'link' | 'reauthorize' }
  onAutoAuthorizeHandled?: () => void
}) {
  const t = useTranslations('Profile.social')
  const {
    data: account,
    error,
    isValidating,
    mutate
  } = useSWR('logto-account-sign-in-methods', fetchMySocialAccount, {
    // Provider rows are static; linked identity details load once per mount
    // and refresh only after an explicit retry or mutation.
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false
  })
  const [pendingUnlink, setPendingUnlink] = useState<SocialLoginProvider>()
  const [pendingVerify, setPendingVerify] = useState<{ provider: SocialLoginProvider; connectorId: string }>()
  const [busyProvider, setBusyProvider] = useState<SocialLoginProvider['target']>()
  const handledAutoAuthorize = useRef<string | undefined>(undefined)
  const currentAccount = error ? undefined : account
  const ssoIdentities = currentAccount?.ssoIdentities ?? []
  const linkedProviderCount = currentAccount
    ? socialLoginProviders().filter((provider) => byTarget(currentAccount, provider.target)).length
    : 0

  /**
   * Ask the CP how this provider links, then follow the answer.
   *
   * Only the `verified` path needs an ownership code, and which providers those
   * are is not knowable here — Logto's own published list omitted Slack. So the
   * console keeps no list: it does what the CP reports.
   */
  const beginLink = async (provider: SocialLoginProvider) => {
    setBusyProvider(provider.target)
    try {
      const state = createSocialState()
      const authorization = await createMySocialIdentityAuthorization(provider.target, state)
      if (authorization.mode === 'direct') {
        // The CP finishes this one, so there is nothing to prove and no code.
        redirectToProvider(provider, authorization.authorizationUri, {
          purpose: 'link',
          target: provider.target,
          state,
          connectorId: authorization.connectorId,
          mode: 'direct'
        })
        return
      }
      const proof = currentAccount?.hasSecurityVerificationMethod ? reusableOwnershipProof() : undefined
      if (currentAccount?.hasSecurityVerificationMethod && !proof) {
        setPendingVerify({ provider, connectorId: authorization.connectorId })
        setBusyProvider(undefined)
        return
      }
      await startAuthorization(provider, 'link', authorization.connectorId, proof)
    } catch (caught) {
      onNotice({ message: accountErrorMessage(caught, { providerName: provider.name, operation: 'link' }) })
      setBusyProvider(undefined)
    }
  }

  /** Park what the callback will need, then leave for the provider. */
  const redirectToProvider = (
    provider: SocialLoginProvider,
    authorizationUri: string,
    flow: Omit<SocialLinkFlow, 'providerName' | 'returnTo' | 'createdAt'>
  ) => {
    const stored = writeSocialLinkFlow({
      ...flow,
      providerName: provider.name,
      returnTo: `${window.location.pathname}${window.location.search}`,
      createdAt: Date.now()
    })
    if (!stored) {
      throw new LogtoAccountError('This browser blocked the temporary account-linking state.', 0)
    }
    window.location.assign(authorizationUri)
  }

  const beginReauthorize = (provider: SocialLoginProvider) => {
    void startAuthorization(provider, 'reauthorize')
  }

  /** The browser-driven half: Logto's Account API is the side with a connector
   *  session, so this is the only way a session-bound provider can be linked. */
  const startAuthorization = async (
    provider: SocialLoginProvider,
    purpose: 'link' | 'reauthorize',
    knownConnectorId?: string,
    currentVerificationRecordId?: string
  ) => {
    setBusyProvider(provider.target)
    try {
      const state = createSocialState()
      const connectorId = knownConnectorId ?? (await resolveMySocialConnectorId(provider.target)).connectorId
      const redirectUri = `${window.location.origin}/auth/social/callback`
      const { authorizationUri, verificationRecordId } = await createSocialVerification(connectorId, redirectUri, state)
      redirectToProvider(provider, authorizationUri, {
        purpose,
        target: provider.target,
        state,
        connectorId,
        mode: 'verified',
        verificationRecordId,
        redirectUri,
        ...(currentVerificationRecordId ? { currentVerificationRecordId } : {})
      })
    } catch (caught) {
      onNotice({
        message: accountErrorMessage(caught, { providerName: provider.name, operation: purpose })
      })
      setBusyProvider(undefined)
    }
  }

  useEffect(() => {
    if (!autoAuthorize) {
      handledAutoAuthorize.current = undefined
      return
    }
    const key = `${autoAuthorize.purpose}:${autoAuthorize.target}`
    if (!currentAccount || handledAutoAuthorize.current === key) return
    const provider = socialLoginProviders().find((candidate) => candidate.target === autoAuthorize.target)
    handledAutoAuthorize.current = key
    onAutoAuthorizeHandled?.()
    if (!provider) {
      onNotice({
        message: t('authorizationUnavailable', { provider: targetName(autoAuthorize.target) })
      })
      return
    }
    const linked = byTarget(currentAccount, autoAuthorize.target)
    if (autoAuthorize.target === 'github' && autoAuthorize.purpose === 'link' && currentAccount.githubRepoIdentity)
      return
    if (autoAuthorize.purpose === 'reauthorize' && linked) beginReauthorize(provider)
    else if (!linked) void beginLink(provider)
  }, [autoAuthorize, currentAccount, onAutoAuthorizeHandled, onNotice])

  const unlink = async (provider: SocialLoginProvider) => {
    await unlinkMySocialIdentity(provider.target)
    await mutate()
    setPendingUnlink(undefined)
  }

  const disconnectRepo = async () => {
    setBusyProvider('github')
    try {
      await unlinkMyGithubRepoAccess()
      await mutate()
    } catch (caught) {
      onNotice({ message: accountErrorMessage(caught) })
    } finally {
      setBusyProvider(undefined)
    }
  }

  const shell = mobile
    ? 'overflow-hidden rounded-lg border border-(--border-subtle) bg-(--surface-card) shadow-(--shadow-xs)'
    : 'card mt-[22px]'
  const header = mobile ? 'border-b border-(--border-subtle) px-4 py-3' : 'cardhead'

  return (
    <>
      {currentAccount?.githubRepoIdentity ? (
        <section className={shell} aria-label={t('repoAccessTitle')}>
          <div className={header}>
            <div className={mobile ? 'font-sans text-[14px] font-semibold leading-normal' : 'cardtitle'}>
              {t('repoAccessTitle')}
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 px-4 py-3.5">
            <div className="min-w-0">
              <div className="truncate font-sans text-[13px] font-medium leading-normal">
                {currentAccount.githubRepoIdentity.login}
              </div>
              <div className="mt-1 font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                {t('repoAccessOnly')}
              </div>
            </div>
            <Button
              variant="ghost"
              size="xs"
              disabled={busyProvider !== undefined}
              onClick={() => void disconnectRepo()}
            >
              {busyProvider === 'github' ? t('unlinking') : t('disconnectRepo')}
            </Button>
          </div>
        </section>
      ) : null}
      <section id="sign-in-methods" className={shell} aria-label={t('title')}>
        <div className={header}>
          <div className={mobile ? '' : 'flex flex-col gap-0.5'}>
            <div className={mobile ? 'font-sans text-[14px] font-semibold leading-normal' : 'cardtitle'}>
              {t('title')}
            </div>
            {!mobile ? (
              <div className="font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                {t('description')}
              </div>
            ) : null}
          </div>
        </div>

        {notice ? <Notice notice={notice} /> : null}

        {!isValidating && (error || !account) ? (
          <div className="flex items-center justify-between gap-4 px-4 py-4">
            <span className="font-sans text-[13px] font-normal leading-normal text-(--status-error)">
              {accountErrorMessage(error)}
            </span>
            <Button variant="secondary" size="xs" onClick={() => void mutate()}>
              {t('retry')}
            </Button>
          </div>
        ) : null}

        <div aria-busy={isValidating}>
          {ssoIdentities.map((sso, index) => (
            // Read-only: the connection's owner administers this identity, and the identity service cannot remove one alone.
            <div
              key={`sso-${index}`}
              className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3.5 desktop:grid-cols-[170px_minmax(0,1fr)_auto] ${
                index > 0 ? 'border-t border-(--border-subtle)' : ''
              }`}
            >
              <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-3">
                <span className="flex h-7 w-7 flex-none items-center justify-center text-(--text-secondary)">
                  <Icon name="key-round" size={18} />
                </span>
                <span className="min-w-0 font-sans text-[13.5px] font-semibold leading-[1.3] break-words">
                  {sso.connectionName ?? t('ssoBadge')}
                </span>
              </div>
              <div className="col-span-2 row-start-2 flex min-h-8 min-w-0 items-center desktop:col-span-1 desktop:col-start-2 desktop:row-start-1">
                {sso.email ? (
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Avatar initials={initialsFrom('', sso.email)} size={32} fontSize={11} />
                    <div className="min-w-0 truncate font-sans text-[13px] font-medium leading-normal">{sso.email}</div>
                  </div>
                ) : (
                  <span className="font-sans text-[13px] font-normal leading-normal text-(--text-tertiary)">
                    {t('linked')}
                  </span>
                )}
              </div>
              {sso.connectionName && (
                <div className="col-start-2 row-start-1 flex items-center justify-end desktop:col-start-3">
                  <span className="flex-none rounded-xs border border-(--border-default) px-[6px] py-px font-mono text-[11px] font-medium leading-normal text-(--text-tertiary)">
                    {t('ssoBadge')}
                  </span>
                </div>
              )}
            </div>
          ))}
          {socialLoginProviders().map((provider, index) => {
            const details = currentAccount ? byTarget(currentAccount, provider.target) : undefined
            const workspace = details?.workspace
            const canUnlink = linkedProviderCount > 1
            return (
              <div
                key={provider.target}
                className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3.5 desktop:grid-cols-[170px_minmax(0,1fr)_auto] ${
                  index > 0 || ssoIdentities.length > 0 ? 'border-t border-(--border-subtle)' : ''
                }`}
              >
                <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-3">
                  <ProviderMark provider={provider} />
                  <span className="truncate font-sans text-[13.5px] font-semibold leading-normal">{provider.name}</span>
                </div>
                <div
                  className={`col-span-2 row-start-2 flex ${detailReserve(provider)} min-w-0 items-center desktop:col-span-1 desktop:col-start-2 desktop:row-start-1`}
                >
                  {currentAccount ? (
                    details ? (
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Avatar
                          src={details?.avatar}
                          initials={initialsFrom(details?.name ?? provider.name, details?.email)}
                          size={32}
                          fontSize={11}
                        />
                        <div className="min-w-0">
                          <div className="truncate font-sans text-[13px] font-medium leading-normal">
                            {details?.name ?? t('linked')}
                          </div>
                          {details?.email ? (
                            <ExternalLine href={details.profileUrl} mono>
                              {details.email}
                            </ExternalLine>
                          ) : null}
                          {workspace ? (
                            <ExternalLine href={workspace.url}>{workspaceLabel(workspace)}</ExternalLine>
                          ) : null}
                        </div>
                      </div>
                    ) : (
                      <span className="font-sans text-[13px] font-normal leading-normal text-(--text-tertiary)">
                        {t('notLinked')}
                      </span>
                    )
                  ) : !error ? (
                    // First-load placeholder shaped like the identity that replaces it.
                    <div className="flex min-w-0 items-center gap-2.5" aria-hidden="true">
                      <span className="h-8 w-8 flex-none animate-pulse rounded-full bg-(--surface-active)" />
                      <span className="min-w-0">
                        <span className="block h-[11px] w-24 animate-pulse rounded-full bg-(--surface-active)" />
                        <span className="mt-[7px] block h-[9px] w-40 animate-pulse rounded-full bg-(--surface-active)" />
                        {provider.target === 'slack' ? (
                          <span className="mt-[7px] block h-[9px] w-20 animate-pulse rounded-full bg-(--surface-active)" />
                        ) : null}
                      </span>
                    </div>
                  ) : null}
                </div>
                <div className="col-start-2 row-start-1 flex items-center justify-end gap-1 desktop:col-start-3">
                  {currentAccount ? (
                    details ? (
                      <>
                        {provider.target === 'lark' || provider.target === 'feishu' ? (
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={busyProvider !== undefined}
                            onClick={() => beginReauthorize(provider)}
                          >
                            {busyProvider === provider.target ? t('reconnecting') : t('reconnect')}
                          </Button>
                        ) : null}
                        {canUnlink ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={busyProvider !== undefined}
                            onClick={() => setPendingUnlink(provider)}
                          >
                            <span className="text-(--status-error)">{t('unlink')}</span>
                          </Button>
                        ) : null}
                      </>
                    ) : (
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={busyProvider !== undefined}
                        onClick={() => void beginLink(provider)}
                      >
                        <Icon name="link" size={14} />
                        {busyProvider === provider.target ? t('linking') : t('link')}
                      </Button>
                    )
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      </section>

      {pendingUnlink ? (
        <UnlinkDialog
          key={pendingUnlink.target}
          provider={pendingUnlink}
          onConfirm={() => unlink(pendingUnlink)}
          onClose={() => setPendingUnlink(undefined)}
        />
      ) : null}

      {pendingVerify ? (
        <VerifyAccountDialog
          key={pendingVerify.provider.target}
          provider={pendingVerify.provider}
          email={currentAccount?.primaryEmail}
          onVerified={async (currentVerificationRecordId, expiresAt) => {
            setPendingVerify(undefined)
            rememberOwnershipProof(currentVerificationRecordId, expiresAt)
            await startAuthorization(
              pendingVerify.provider,
              'link',
              pendingVerify.connectorId,
              currentVerificationRecordId
            )
          }}
          onClose={() => setPendingVerify(undefined)}
        />
      ) : null}
    </>
  )
}
