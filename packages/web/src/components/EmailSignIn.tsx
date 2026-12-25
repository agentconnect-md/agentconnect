'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { AuthFrame, useLastSignIn } from '@/components/Auth'
import AuthEmailForm from '@/components/AuthEmailForm'
import { Button } from '@/components/ui'
import { requestSignInLink, type SignInLinkRefusal } from '@/lib/api'
import { loginWithSso } from '@/lib/auth'
import { clearSsoTest, EMAIL_RE, notePendingSignIn, noteSignInLinkAsked, signInLinkAskId } from '@/lib/organization-sso'

const NOTICE = {
  invalid: 'emailInvalid',
  subaddress: 'emailSubaddress',
  domain: 'emailDomain',
  captcha: 'captchaFailed',
  limited: 'linkLimited',
  failed: 'linkFailed'
} as const satisfies Record<SignInLinkRefusal, string>

const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

interface TurnstileApi {
  render(el: HTMLElement, options: Record<string, unknown>): string
  reset(id: string): void
  remove(id: string): void
}

const turnstileApi = () => (window as unknown as { turnstile?: TurnstileApi }).turnstile

// One script per page load, however many times the widget mounts.
let turnstileScript: Promise<void> | undefined
function loadTurnstile(): Promise<void> {
  turnstileScript ??= new Promise((resolve, reject) => {
    if (turnstileApi()) return resolve()
    const script = document.createElement('script')
    script.src = TURNSTILE_SRC
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => {
      turnstileScript = undefined
      reject(new Error('turnstile failed to load'))
    }
    document.head.appendChild(script)
  })
  return turnstileScript
}

/** The Turnstile check; a token is spent by one request, so a changed `round` asks for a new one. */
function Turnstile({
  siteKey,
  round,
  onToken
}: {
  siteKey: string
  round: number
  onToken: (token: string | null) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const widget = useRef<string | null>(null)
  const locale = useLocale()

  useEffect(() => {
    let gone = false
    void loadTurnstile()
      .then(() => {
        const api = turnstileApi()
        if (gone || !api || !host.current) return
        widget.current = api.render(host.current, {
          sitekey: siteKey,
          language: locale === 'zh-CN' ? 'zh-CN' : 'en',
          // ponytail: read once, since the widget's own default follows the device and not the page; redraw on a theme change if that matters.
          theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
          callback: (token: string) => onToken(token),
          'expired-callback': () => onToken(null),
          'error-callback': () => onToken(null)
        })
      })
      .catch(() => onToken(null))
    return () => {
      gone = true
      if (widget.current) turnstileApi()?.remove(widget.current)
      widget.current = null
    }
    // Drawn once per site key: `onToken` is a state setter and the language is read when the widget is made.
  }, [siteKey])

  useEffect(() => {
    if (round > 0 && widget.current) turnstileApi()?.reset(widget.current)
  }, [round])

  return <div ref={host} className="mt-3 min-h-[65px]" />
}

/** The email page: an allowed address is sent a one-time sign-in link; a domain bound to an organization goes to its SSO. */
export default function EmailSignIn({ turnstileSiteKey }: { turnstileSiteKey?: string }) {
  const t = useTranslations('Auth.login')
  const locale = useLocale()
  const last = useLastSignIn(true)
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<SignInLinkRefusal | null>(null)
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [captchaToken, setCaptchaToken] = useState<string | null>(null)
  const [round, setRound] = useState(0)

  // The remembered address arrives after hydration; it never replaces one being typed.
  useEffect(() => {
    if (last?.method === 'link') setEmail((current) => current || last.email)
  }, [last])

  const submit = async () => {
    const address = email.trim()
    if (busy) return
    if (!EMAIL_RE.test(address)) return setNotice('invalid')
    if (turnstileSiteKey && !captchaToken) return setNotice('captcha')
    setBusy(true)
    setNotice(null)
    const askId = signInLinkAskId(address)
    const result = await requestSignInLink(
      {
        email: address,
        ...(captchaToken ? { captchaToken } : {}),
        locale: locale === 'zh-CN' ? 'zh-CN' : 'en',
        askId
      },
      AbortSignal.timeout(20_000)
    ).catch(() => ({ refused: 'failed' as const }))
    if ('connector' in result) {
      notePendingSignIn({ method: 'email', email: address })
      // The page leaves for the identity provider; the button keeps its busy state until it does.
      clearSsoTest()
      await loginWithSso(result.connector.connectorId, address).catch(() => {
        setNotice('failed')
        setBusy(false)
      })
      return
    }
    // The request spent the token whatever it answered.
    setCaptchaToken(null)
    setRound((n) => n + 1)
    setBusy(false)
    if ('sent' in result) {
      // The link then signs in without a second click, in this browser alone.
      noteSignInLinkAsked(address, askId)
      setSentTo(address)
    } else setNotice(result.refused)
  }

  const otherOptions = (
    <p className="mt-5 text-center">
      <Link
        href="/login"
        className="font-sans text-[12.5px] font-medium leading-[1.6] text-(--text-link) no-underline hover:underline"
      >
        {t('otherOptions')}
      </Link>
    </p>
  )

  if (sentTo) {
    return (
      <AuthFrame
        title={t('linkSentTitle')}
        subtitle={t.rich('linkSent', {
          email: sentTo,
          b: (chunks) => <span className="block font-semibold text-(--text-primary) wrap-anywhere">{chunks}</span>
        })}
      >
        <p role="status" className="mt-3.5 font-sans text-[14px] font-normal leading-normal text-(--text-secondary)">
          {t('linkSentOpen')}
        </p>
        <Button
          variant="secondary"
          className="mt-[26px] h-11 w-full rounded-md text-[14px]"
          onClick={() => setSentTo(null)}
        >
          {t('useAnotherEmail')}
        </Button>
        <p className="mt-3 text-center font-sans text-[12px] font-normal leading-[1.6] text-(--text-tertiary)">
          {t('linkSentHint')}
        </p>
        {otherOptions}
      </AuthFrame>
    )
  }

  return (
    <AuthFrame title={t('emailTitle')} subtitle={t('emailSubtitle')}>
      <AuthEmailForm
        label={t('emailLabel')}
        placeholder={t('emailLinkPlaceholder')}
        value={email}
        onChange={(value) => {
          setEmail(value)
          setNotice(null)
        }}
        busy={busy}
        notice={notice ? { text: t(NOTICE[notice]), failed: true } : null}
        submitLabel={t('sendLink')}
        onSubmit={() => void submit()}
      >
        {turnstileSiteKey && <Turnstile siteKey={turnstileSiteKey} round={round} onToken={setCaptchaToken} />}
      </AuthEmailForm>
      {otherOptions}
    </AuthFrame>
  )
}
