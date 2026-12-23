/** The sign-in link message (email-link-sign-in.md §3): composed here, sent through the deployment's Email sender. */

export type EmailSignInLocale = 'en' | 'zh-CN'

const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const COPY: Record<
  EmailSignInLocale,
  { subject: string; lead: string; action: string; expiry: (minutes: number) => string; ignore: string }
> = {
  en: {
    subject: 'Your AgentConnect sign-in link',
    lead: 'Use this link to sign in to AgentConnect:',
    action: 'Sign in to AgentConnect',
    expiry: (minutes) => `The link works once and expires in ${minutes} minutes.`,
    ignore: 'If you did not ask for it, ignore this email. Nobody can sign in without the link.'
  },
  'zh-CN': {
    subject: '你的 AgentConnect 登录链接',
    lead: '使用下面的链接登录 AgentConnect：',
    action: '登录 AgentConnect',
    expiry: (minutes) => `链接只能使用一次，${minutes} 分钟后失效。`,
    ignore: '如果这不是你本人的操作，请忽略这封邮件。没有这个链接，任何人都无法登录。'
  }
}

/** The page a link opens; the token rides the fragment so no server, proxy or referrer sees it. */
export function emailSignInUrl(consoleOrigin: string, email: string, token: string): string {
  const fragment = new URLSearchParams({ email, token }).toString()
  return `${consoleOrigin.replace(/\/+$/, '')}/auth/email#${fragment}`
}

export function emailSignInMail(input: { url: string; locale: EmailSignInLocale; expiresInMinutes: number }): {
  subject: string
  text: string
  html: string
} {
  const copy = COPY[input.locale]
  const expiry = copy.expiry(input.expiresInMinutes)
  return {
    subject: copy.subject,
    text: [copy.lead, input.url, expiry, copy.ignore].join('\n\n') + '\n',
    html: [
      `<p>${html(copy.lead)}</p>`,
      `<p><a href="${html(input.url)}">${html(copy.action)}</a></p>`,
      `<p>${html(expiry)}</p>`,
      `<p>${html(copy.ignore)}</p>`
    ].join('\n')
  }
}
