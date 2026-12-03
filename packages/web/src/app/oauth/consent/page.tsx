'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { isAuthConfigured, getUser, login } from '@/lib/auth'
import { getOAuthConsentContext, postOAuthConsent, type OAuthConsentContext } from '@/lib/api'
import { writeFlowState } from '@/lib/flow-state'
import { Spinner } from '@/components/marks'

// The OAuth consent screen (agent-assistant.md §7.3). The CP's /oauth/authorize
// bounces a remote MCP client's browser here; this page authenticates the human
// (Logto — the CP holds no browser session), shows what the client is asking for,
// lets the user pick which org to grant, and posts the decision back to the CP,
// which mints the authorization code and returns the URL to bounce back to the client.

interface AuthzParams {
  clientId: string
  redirectUri: string
  codeChallenge: string
  codeChallengeMethod: string
  scope?: string
  state?: string
  resource?: string
}

export default function OAuthConsentPage() {
  const t = useTranslations('Auth.oauth')
  const [params, setParams] = useState<AuthzParams | null>(null)
  const [ctx, setCtx] = useState<OAuthConsentContext | null>(null)
  const [orgId, setOrgId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState<null | 'allow' | 'deny'>(null)

  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    const clientId = q.get('client_id') ?? ''
    const redirectUri = q.get('redirect_uri') ?? ''
    if (!clientId || !redirectUri) {
      setError(t('invalidRequest'))
      return
    }
    const p: AuthzParams = {
      clientId,
      redirectUri,
      codeChallenge: q.get('code_challenge') ?? '',
      codeChallengeMethod: q.get('code_challenge_method') ?? '',
      ...(q.get('scope') ? { scope: q.get('scope')! } : {}),
      ...(q.get('state') ? { state: q.get('state')! } : {}),
      ...(q.get('resource') ? { resource: q.get('resource')! } : {})
    }
    // The app asked for a device sign-in (mobile-devices-qr-login.md §5.3); the CP decides whether the notice applies.
    const device = q.get('agentconnect_device') === '1'
    setParams(p)
    void (async () => {
      // Sign in first and come back here; an expired session returns here too (auth.ts). No-auth installs skip this.
      if (isAuthConfigured() && !(await getUser())) {
        writeFlowState('returnTo', window.location.pathname + window.location.search)
        await login()
        return
      }
      try {
        const c = await getOAuthConsentContext(clientId, redirectUri, p.scope, device)
        setCtx(c)
        setOrgId(c.organizations[0]?.id ?? '')
      } catch (e) {
        setError(e instanceof Error ? e.message : t('loadError'))
      }
    })()
  }, [t])

  async function decide(decision: 'allow' | 'deny') {
    if (!params) return
    if (decision === 'allow' && !orgId) {
      setError(t('selectOrganization'))
      return
    }
    setSubmitting(decision)
    setError(null)
    try {
      // Only a page that showed the device notice asks for a device grant.
      const { redirectUrl } = await postOAuthConsent({
        ...params,
        orgId,
        decision,
        ...(ctx?.device ? { device: true } : {})
      })
      window.location.href = redirectUrl
    } catch (e) {
      setError(e instanceof Error ? e.message : t('genericError'))
      setSubmitting(null)
    }
  }

  const appName = ctx?.clientName || t('application')
  const destination = params ? redirectDestination(params.redirectUri) : null
  const scopeLabels: Record<string, string> = {
    'mcp:read': t('scopes.read'),
    'mcp:write': t('scopes.write'),
    ahp: t('scopes.ahp')
  }

  return (
    <div className="authpage">
      <div className="m-auto flex w-full max-w-[420px] flex-col gap-[20px] rounded-[14px] border border-(--border-default) bg-(--surface-card) p-[28px] font-sans">
        {error && !ctx && !params ? (
          <p className="text-[14px] leading-normal text-(--red-600)">{error}</p>
        ) : !ctx ? (
          <div className="flex flex-col items-center gap-[16px] py-[24px] text-[14px] text-(--text-secondary)">
            <Spinner size={40} />
            {t('preparing')}
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-[6px]">
              <h1 className="text-[18px] font-semibold leading-tight text-(--text-primary) [overflow-wrap:anywhere]">
                {t('title', { appName })}
              </h1>
              <p className="text-[13px] leading-normal text-(--text-secondary) [overflow-wrap:anywhere]">
                {t('description', { appName })}
              </p>
            </div>

            {destination && (
              <div className="flex flex-col gap-[6px]">
                <span className="text-[12px] font-medium uppercase tracking-wide text-(--text-tertiary)">
                  {t('redirectLabel')}
                </span>
                <span
                  className="mono text-[14px] font-semibold leading-normal text-(--text-primary) [overflow-wrap:anywhere]"
                  title={params?.redirectUri}
                >
                  {destination.local ? t('thisDevice', { host: destination.host }) : destination.host}
                </span>
                <p className="text-[12px] leading-normal text-(--text-secondary)">{t('selfReportedName')}</p>
              </div>
            )}

            <div className="flex flex-col gap-[8px]">
              <span className="text-[12px] font-medium uppercase tracking-wide text-(--text-tertiary)">
                {t('permissions')}
              </span>
              <ul className="flex flex-col gap-[6px]">
                {ctx.scopes.map((s) => (
                  <li key={s} className="text-[13px] leading-normal text-(--text-primary)">
                    • {scopeLabels[s] ?? s}
                  </li>
                ))}
              </ul>
              {ctx.device && (
                <p className="text-[13px] leading-normal text-(--text-primary)" data-device-notice="">
                  {t('deviceNotice')}
                </p>
              )}
            </div>

            <label className="flex flex-col gap-[6px]">
              <span className="text-[12px] font-medium uppercase tracking-wide text-(--text-tertiary)">
                {t('organization')}
              </span>
              <select
                value={orgId}
                onChange={(e) => setOrgId(e.target.value)}
                disabled={submitting !== null}
                className="rounded-[8px] border border-(--border-default) bg-(--surface-card) px-[10px] py-[8px] text-[14px] text-(--text-primary)"
              >
                {ctx.organizations.length === 0 && <option value="">{t('noOrganizations')}</option>}
                {ctx.organizations.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name || o.slug} ({o.role})
                  </option>
                ))}
              </select>
            </label>

            {error && <p className="text-[13px] leading-normal text-(--red-600)">{error}</p>}

            <div className="flex gap-[10px]">
              <button
                type="button"
                onClick={() => decide('deny')}
                disabled={submitting !== null}
                className="flex-1 rounded-[8px] border border-(--border-default) px-[14px] py-[9px] text-[14px] font-medium text-(--text-primary) disabled:opacity-50"
              >
                {t('deny')}
              </button>
              <button
                type="button"
                onClick={() => decide('allow')}
                disabled={submitting !== null || ctx.organizations.length === 0}
                className="flex-1 rounded-[8px] bg-(--brand) px-[14px] py-[9px] text-[14px] font-medium text-white disabled:opacity-50"
              >
                {submitting === 'allow' ? t('authorizing') : t('authorize')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** The host the authorization code will be sent to — the one thing on this screen the requesting app cannot choose freely. */
function redirectDestination(redirectUri: string): { host: string; local: boolean } | null {
  let url: URL
  try {
    url = new URL(redirectUri)
  } catch {
    return null
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  return { host: url.host, local }
}
