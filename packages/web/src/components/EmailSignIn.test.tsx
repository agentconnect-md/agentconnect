// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ requestSignInLink: vi.fn(), loginWithSso: vi.fn(), loginWithEmailLink: vi.fn() }))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  requestSignInLink: mocks.requestSignInLink
}))
vi.mock('@/lib/auth', () => ({
  isAuthConfigured: () => true,
  login: vi.fn(),
  loginWithSso: mocks.loginWithSso,
  loginWithEmailLink: mocks.loginWithEmailLink
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/i18n/actions', () => ({ setLocale: vi.fn() }))

import EmailSignIn from './EmailSignIn'
import EmailLinkLanding from './EmailLinkLanding'
import {
  commitPendingSignIn,
  noteSignInLinkAsked,
  readLastSignIn,
  signInLinkAskId,
  takeSignInLinkAsked
} from '@/lib/organization-sso'

let host: HTMLDivElement
let root: Root

const field = () => host.querySelector('input[type="email"]') as HTMLInputElement
const alert = () => host.querySelector('[role="alert"]')?.textContent
const tick = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))))

async function submit(email: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), email)
    field().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await tick()
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  localStorage.clear()
  sessionStorage.clear()
  for (const mock of Object.values(mocks)) mock.mockReset()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  delete (window as { turnstile?: unknown }).turnstile
})

describe('the email page', () => {
  it('asks for an address, prefills the one used last, and links back to the other options', async () => {
    localStorage.setItem('ac.lastSignIn', JSON.stringify({ method: 'link', email: 'dana@example.test' }))
    await act(async () => root.render(<EmailSignIn />))
    expect(host.querySelector('h1')!.textContent).toBe('Sign in with email')
    expect(host.querySelector('form label')!.textContent).toBe('Email')
    expect(field().value).toBe('dana@example.test')
    expect(host.querySelector('button[type="submit"]')!.textContent).toBe('Send sign-in link')
    expect(host.querySelector('a')!.getAttribute('href')).toBe('/login')
  })

  it('says the link is on its way and lets the visitor try another address', async () => {
    mocks.requestSignInLink.mockResolvedValue({ sent: true })
    await act(async () => root.render(<EmailSignIn />))
    await submit(' dana@example.test ')
    expect(mocks.requestSignInLink.mock.calls[0]![0]).toEqual({
      email: 'dana@example.test',
      locale: 'en',
      askId: expect.any(String)
    })
    expect(host.querySelector('h1')!.textContent).toBe('Check your inbox')
    expect(host.querySelector('.asub')!.textContent).toBe('We sent a sign-in link to dana@example.test')
    expect(host.querySelector('[role="status"]')!.textContent).toBe(
      'Open it on this device within 10 minutes. The link works once.'
    )
    expect(host.querySelector('form')).toBeNull()

    const another = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Use another email')!
    expect(another.nextElementSibling!.textContent).toBe('Didn’t get it? Check your spam folder.')
    await act(async () => another.click())
    expect(field().value).toBe('dana@example.test')
  })

  it('refuses what is no address without asking the server', async () => {
    await act(async () => root.render(<EmailSignIn />))
    await submit('not an address')
    expect(mocks.requestSignInLink).not.toHaveBeenCalled()
    expect(alert()).toBe('Enter a valid email address.')
  })

  it.each([
    ['subaddress', 'Email addresses with “+” aren’t supported for email sign-in.'],
    ['domain', 'This email provider isn’t supported for email sign-in. Use another sign-in option.'],
    ['limited', 'Too many links requested. Try again later.'],
    ['failed', 'Couldn’t send the link. Try again.']
  ] as const)('explains a %s refusal and clears it on the next keystroke', async (refused, message) => {
    mocks.requestSignInLink.mockResolvedValue({ refused })
    await act(async () => root.render(<EmailSignIn />))
    await submit('dana@example.test')
    expect(alert()).toBe(message)
    expect(field().getAttribute('aria-invalid')).toBe('true')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), 'dana@example.tes')
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(alert()).toBeUndefined()
  })

  it('treats a request that never answers as a failure', async () => {
    mocks.requestSignInLink.mockRejectedValue(new Error('offline'))
    await act(async () => root.render(<EmailSignIn />))
    await submit('dana@example.test')
    expect(alert()).toBe('Couldn’t send the link. Try again.')
  })

  it('leaves for the organization’s connector when the address signs in through one', async () => {
    mocks.requestSignInLink.mockResolvedValue({ connector: { connectorId: 'connector-1' } })
    mocks.loginWithSso.mockResolvedValue(undefined)
    await act(async () => root.render(<EmailSignIn />))
    await submit('dana@corp.example.test')
    expect(mocks.loginWithSso).toHaveBeenCalledWith('connector-1', 'dana@corp.example.test')
    commitPendingSignIn()
    expect(readLastSignIn()).toEqual({ method: 'email', email: 'dana@corp.example.test' })
  })

  it('asks for the Turnstile check first, sends its token, and asks again after each request', async () => {
    let options: Record<string, (token?: string) => void> = {}
    const reset = vi.fn()
    Object.assign(window, {
      turnstile: {
        render: (_el: HTMLElement, given: typeof options) => ((options = given), 'widget-1'),
        reset,
        remove: vi.fn()
      }
    })
    mocks.requestSignInLink.mockResolvedValue({ refused: 'captcha' })
    await act(async () => root.render(<EmailSignIn turnstileSiteKey="site-1" />))
    await tick()
    expect(options.sitekey).toBe('site-1')
    expect(options.theme).toBe('light')

    await submit('dana@example.test')
    expect(mocks.requestSignInLink).not.toHaveBeenCalled()
    expect(alert()).toBe('Complete the verification and try again.')

    await act(async () => options.callback!('token-1'))
    await submit('dana@example.test')
    expect(mocks.requestSignInLink.mock.calls[0]![0]).toEqual({
      email: 'dana@example.test',
      captchaToken: 'token-1',
      locale: 'en',
      askId: expect.any(String)
    })
    expect(reset).toHaveBeenCalledWith('widget-1')

    // The token went with that request; the next one needs a new check.
    await submit('dana@example.test')
    expect(mocks.requestSignInLink).toHaveBeenCalledTimes(1)
  })

  it('draws the Turnstile check dark on a dark page', async () => {
    let options: Record<string, unknown> = {}
    Object.assign(window, {
      turnstile: { render: (_el: HTMLElement, given: typeof options) => ((options = given), 'w'), remove: vi.fn() }
    })
    document.documentElement.dataset.theme = 'dark'
    try {
      await act(async () => root.render(<EmailSignIn turnstileSiteKey="site-1" />))
      await tick()
      expect(options.theme).toBe('dark')
    } finally {
      delete document.documentElement.dataset.theme
    }
  })
})

describe('the page a sign-in link opens', () => {
  const open = async (hash: string) => {
    window.history.replaceState(null, '', `/auth/email${hash}`)
    await act(async () => root.render(<EmailLinkLanding />))
  }
  const button = () => host.querySelector('button') as HTMLButtonElement

  it('goes straight on in the browser that asked for the link, and takes the token off the address bar', async () => {
    mocks.loginWithEmailLink.mockResolvedValue(undefined)
    noteSignInLinkAsked('dana@example.test', 'ask-1')
    await open('#email=dana%40example.test&token=tok+en%2F1&ask=ask-1')
    await tick()
    expect(window.location.hash).toBe('')
    expect(host.querySelector('h1')!.textContent).toBe('Signing you in')
    expect(host.querySelector('.asub')!.textContent).toBe('You’re signing in as dana@example.test.')
    expect(mocks.loginWithEmailLink).toHaveBeenCalledExactlyOnceWith('dana@example.test', 'tok en/1')
    // Nothing to press while the page is on its way to the identity service.
    expect(host.querySelector('button')).toBeNull()
    commitPendingSignIn()
    expect(readLastSignIn()).toEqual({ method: 'link', email: 'dana@example.test' })
    // One asking covers one link.
    expect(takeSignInLinkAsked('ask-1')).toBe(false)
  })

  it('goes straight on when the asked address leads to an account with another address of its own', async () => {
    mocks.requestSignInLink.mockResolvedValue({ sent: true })
    mocks.loginWithEmailLink.mockResolvedValue(undefined)
    await act(async () => root.render(<EmailSignIn />))
    await submit('second@example.test')
    const { askId } = mocks.requestSignInLink.mock.calls[0]![0] as { askId: string }
    // Asking again keeps the id, so the first link still counts as this browser's.
    expect(signInLinkAskId('Second@example.test')).toBe(askId)
    expect(signInLinkAskId('third@example.test')).not.toBe(askId)
    await open(`#email=first%40example.test&token=t&ask=${askId}`)
    await tick()
    expect(mocks.loginWithEmailLink).toHaveBeenCalledExactlyOnceWith('first@example.test', 't')
  })

  it('waits for a click where the link was not asked for: another browser, another asking, or too long ago', async () => {
    mocks.loginWithEmailLink.mockResolvedValue(undefined)
    for (const prepare of [
      () => {},
      () => noteSignInLinkAsked('dana@example.test', 'ask-2'),
      () =>
        localStorage.setItem('ac.signInLinkAsked', JSON.stringify({ id: 'ask-1', email: 'dana@example.test', at: 0 }))
    ]) {
      localStorage.clear()
      prepare()
      await open('#email=dana%40example.test&token=t&ask=ask-1')
      await tick()
      expect(host.querySelector('h1')!.textContent).toBe('Continue signing in')
      expect(host.querySelector('.asub')!.textContent).toBe('You’re signing in as dana@example.test.')
      expect(mocks.loginWithEmailLink).not.toHaveBeenCalled()
      await act(async () => root.unmount())
      root = createRoot(host)
    }
    await open('#email=dana%40example.test&token=t')
    await act(async () => button().click())
    expect(mocks.loginWithEmailLink).toHaveBeenCalledExactlyOnceWith('dana@example.test', 't')
  })

  it.each(['', '#token=only', '#email=not-an-address&token=t', '#email=dana%40example.test'])(
    'offers a new link when the fragment is %j',
    async (hash) => {
      await open(hash)
      expect(host.querySelector('h1')!.textContent).toBe('This link can’t be used')
      expect(host.querySelector('button')).toBeNull()
      expect(host.querySelector('a')!.getAttribute('href')).toBe('/login/email')
      expect(mocks.loginWithEmailLink).not.toHaveBeenCalled()
    }
  )

  it('lets the visitor try again when leaving for the identity service fails', async () => {
    mocks.loginWithEmailLink.mockRejectedValueOnce(new Error('storage blocked')).mockResolvedValue(undefined)
    noteSignInLinkAsked('dana@example.test', 'ask-1')
    await open('#email=dana%40example.test&token=t&ask=ask-1')
    await tick()
    // Leaving failed, so the page offers the step by hand, and a new link beside it.
    expect(host.querySelector('h1')!.textContent).toBe('Continue signing in')
    expect(host.querySelector('a')!.getAttribute('href')).toBe('/login/email')
    await act(async () => button().click())
    await tick()
    expect(mocks.loginWithEmailLink).toHaveBeenCalledTimes(2)
    expect(mocks.loginWithEmailLink).toHaveBeenLastCalledWith('dana@example.test', 't')
  })
})
