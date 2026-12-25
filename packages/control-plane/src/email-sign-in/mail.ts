/** The sign-in link message (email-link-sign-in.md §3): composed here, sent through the deployment's Email sender. */

export type EmailSignInLocale = 'en' | 'zh-CN'

const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

type Copy = {
  subject: string
  lead: string
  intro: (email: string) => string
  action: string
  expiry: (minutes: number) => string
  fallback: string
  ignore: string
}

const COPY: Record<EmailSignInLocale, Copy> = {
  en: {
    subject: 'Your AgentConnect sign-in link',
    lead: 'Use this link to sign in to AgentConnect:',
    intro: (email) => `Use the button below to sign in as ${email}.`,
    action: 'Sign in to AgentConnect',
    expiry: (minutes) => `The link works once and expires in ${minutes} minutes.`,
    fallback: 'Button not working? Copy this link into your browser:',
    ignore: 'If you did not ask for it, ignore this email. Nobody can sign in without the link.'
  },
  'zh-CN': {
    subject: '你的 AgentConnect 登录链接',
    lead: '使用下面的链接登录 AgentConnect：',
    intro: (email) => `点击下面的按钮，以 ${email} 登录。`,
    action: '登录 AgentConnect',
    expiry: (minutes) => `链接只能使用一次，${minutes} 分钟后失效。`,
    fallback: '按钮打不开？把这个链接复制到浏览器：',
    ignore: '如果这不是你本人的操作，请忽略这封邮件。没有这个链接，任何人都无法登录。'
  }
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif"

// Tables and inline styles only: mail clients drop style sheets, flex and SVG.
function page(copy: Copy, input: { url: string; email: string; expiry: string }): string {
  const url = html(input.url)
  const logo = html(`${new URL(input.url).origin}/apple-icon.png`)
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;font-family:${FONT}">
<tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e4e8ed;border-radius:12px">
<tr><td style="padding:32px">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="padding-right:8px"><img src="${logo}" width="28" height="28" alt="" style="display:block;border:0"></td>
<td style="font-size:17px;font-weight:600;color:#3a2a4d">AgentConnect</td>
</tr></table>
<h1 style="margin:28px 0 8px;font-size:20px;line-height:28px;font-weight:600;color:#1a212b">${html(copy.action)}</h1>
<p style="margin:0 0 24px;font-size:14px;line-height:24px;color:#525d6b">${html(copy.intro(input.email))}</p>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="#c62a78" style="border-radius:8px">
<a href="${url}" style="display:inline-block;padding:11px 22px;font-size:14px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none">${html(copy.action)}</a>
</td></tr></table>
<p style="margin:24px 0;font-size:13px;line-height:22px;color:#525d6b">${html(input.expiry)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:12px 14px;background:#f4f6f8;border-radius:8px;font-size:12px;line-height:20px;color:#6f7b8a">
${html(copy.fallback)}<br><a href="${url}" style="color:#3a4452;word-break:break-all">${url}</a>
</td></tr></table>
<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e4e8ed;font-size:12px;line-height:20px;color:#6f7b8a">${html(copy.ignore)}</p>
</td></tr>
</table>
</td></tr>
</table>`
}

/** The page a link opens; the token rides the fragment so no server, proxy or referrer sees it. */
export function emailSignInUrl(consoleOrigin: string, email: string, token: string, askId?: string): string {
  const fragment = new URLSearchParams({ email, token, ...(askId ? { ask: askId } : {}) }).toString()
  return `${consoleOrigin.replace(/\/+$/, '')}/auth/email#${fragment}`
}

export function emailSignInMail(input: {
  url: string
  email: string
  locale: EmailSignInLocale
  expiresInMinutes: number
}): {
  subject: string
  text: string
  html: string
} {
  const copy = COPY[input.locale]
  const expiry = copy.expiry(input.expiresInMinutes)
  return {
    subject: copy.subject,
    text: [copy.lead, input.url, expiry, copy.ignore].join('\n\n') + '\n',
    html: page(copy, { url: input.url, email: input.email, expiry })
  }
}
