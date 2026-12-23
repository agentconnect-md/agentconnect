import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect ${url}`)
  }),
  env: {} as Record<string, string | undefined>
}))

vi.mock('next/navigation', () => ({ redirect: mocks.redirect, useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/public-env', () => ({ resolvePublicEnv: async () => mocks.env }))

import EmailLoginPage from './page'

const configured = { LOGTO_ENDPOINT: 'https://auth.example.test', LOGTO_APP_ID: 'console' }

afterEach(() => {
  mocks.redirect.mockClear()
  vi.unstubAllEnvs()
})

it('sends the visitor to /login when the deployment sends no sign-in links', async () => {
  mocks.env = { ...configured }
  await expect(EmailLoginPage()).rejects.toThrow('redirect /login')
})

it('sends the visitor to /login when sign-in is not configured', async () => {
  vi.stubEnv('NEXT_PUBLIC_LOGTO_ENDPOINT', '')
  vi.stubEnv('NEXT_PUBLIC_LOGTO_APP_ID', '')
  mocks.env = { EMAIL_SIGN_IN: 'true' }
  await expect(EmailLoginPage()).rejects.toThrow('redirect /login')
})

it('renders the email page, with the Turnstile site when one is set', async () => {
  mocks.env = { ...configured, EMAIL_SIGN_IN: 'true' }
  expect((await EmailLoginPage()).props).toEqual({})
  mocks.env = { ...configured, EMAIL_SIGN_IN: 'true', TURNSTILE_SITE_KEY: 'site-1' }
  expect((await EmailLoginPage()).props).toEqual({ turnstileSiteKey: 'site-1' })
  expect(mocks.redirect).not.toHaveBeenCalled()
})
