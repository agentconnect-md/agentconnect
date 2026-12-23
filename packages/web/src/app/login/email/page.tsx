import { redirect } from 'next/navigation'
import EmailSignIn from '@/components/EmailSignIn'
import { resolvePublicEnv } from '@/lib/public-env'

export default async function EmailLoginPage() {
  const env = await resolvePublicEnv()
  const authOn = Boolean(
    (env.LOGTO_ENDPOINT || process.env.NEXT_PUBLIC_LOGTO_ENDPOINT) &&
    (env.LOGTO_APP_ID || process.env.NEXT_PUBLIC_LOGTO_APP_ID)
  )
  // Only a deployment that sends sign-in links has this page; anywhere else the login page has every method.
  if (env.EMAIL_SIGN_IN !== 'true' || !authOn) redirect('/login')
  return <EmailSignIn {...(env.TURNSTILE_SITE_KEY ? { turnstileSiteKey: env.TURNSTILE_SITE_KEY } : {})} />
}
