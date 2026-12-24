// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SocialLoginButtons from './SocialLoginButtons'
import { selectEnabledProviders } from '@/lib/social-login-providers'

let container: HTMLDivElement
let root: Root

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

describe('SocialLoginButtons regional preference', () => {
  it.each([
    ['lark,feishu', 'lark', 'Lark'],
    ['feishu,lark', 'feishu', 'Feishu']
  ] as const)('defaults %s to %s', async (configured, target, label) => {
    const onContinue = vi.fn()
    await act(async () => {
      root.render(<SocialLoginButtons providers={selectEnabledProviders(configured)} onContinue={onContinue} />)
    })

    const button = container.querySelector<HTMLButtonElement>(`button[aria-label="Continue with ${label}"]`)
    expect(button).not.toBeNull()

    await act(async () => button?.click())
    expect(onContinue).toHaveBeenCalledWith(target)
  })
})

describe('SocialLoginButtons layout', () => {
  const labels = () =>
    [...container.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.textContent)

  it('shows the first four buttons and the rest as an icon row', async () => {
    await act(async () => {
      root.render(<SocialLoginButtons providers={selectEnabledProviders('*')} onContinue={vi.fn()} />)
    })

    expect(labels()).toEqual([
      'Continue with Google',
      'Continue with GitHub',
      'Continue with Slack',
      'Continue with Microsoft',
      'Continue with GitLab',
      'Continue with Lark / Feishu',
      'Continue with Discord',
      'Continue with Telegram',
      'Continue with Mattermost'
    ])

    const regional = container.querySelector<HTMLButtonElement>('button[aria-label="Continue with Lark / Feishu"]')
    await act(async () => regional?.click())
    expect(labels().slice(9)).toEqual(['Continue with Lark', 'Continue with Feishu'])
  })

  it('shows a lone extra provider as a fifth labeled button', async () => {
    await act(async () => {
      root.render(
        <SocialLoginButtons
          providers={selectEnabledProviders('google,slack,github,gitlab,discord')}
          onContinue={vi.fn()}
        />
      )
    })
    expect(labels()).toEqual([
      'Continue with Google',
      'Continue with GitHub',
      'Continue with Slack',
      'Continue with GitLab',
      'Continue with Discord'
    ])
    expect(container.querySelector('button[aria-label="Continue with Discord"]')).toBeNull()
  })

  it('moves the next provider up when one of the first four is not enabled', async () => {
    await act(async () => {
      root.render(
        <SocialLoginButtons providers={selectEnabledProviders('telegram,discord,slack,google')} onContinue={vi.fn()} />
      )
    })
    expect(labels()).toEqual([
      'Continue with Google',
      'Continue with Slack',
      'Continue with Discord',
      'Continue with Telegram'
    ])
  })
})

describe('SocialLoginButtons email entry', () => {
  const email = { href: '/login/email', lastUsed: false }
  const row = () =>
    [...container.querySelectorAll('[title]')].map((node) => `${node.tagName} ${node.getAttribute('title')}`)
  const emailBar = () =>
    [...container.querySelectorAll('a.sso')].find((node) => node.textContent?.includes('Continue with email'))

  it('ends the icon row with the email entry', async () => {
    await act(async () => {
      root.render(<SocialLoginButtons providers={selectEnabledProviders('*')} onContinue={vi.fn()} email={email} />)
    })
    expect(row()[0]).toBe('BUTTON Continue with GitLab')
    expect(row().at(-1)).toBe('A Continue with email')
    const link = container.querySelector('a[title="Continue with email"]')!
    expect(link.getAttribute('href')).toBe('/login/email')
    expect(link.getAttribute('aria-label')).toBe('Continue with email')
    expect(emailBar()).toBeUndefined()
  })

  it('keeps a lone extra provider in the row beside it', async () => {
    await act(async () => {
      root.render(
        <SocialLoginButtons
          providers={selectEnabledProviders('google,slack,github,gitlab,discord')}
          onContinue={vi.fn()}
          email={email}
        />
      )
    })
    expect(row()).toEqual(['BUTTON Continue with Discord', 'A Continue with email'])
  })

  it('is a labeled bar with no divider when no provider is left for the row', async () => {
    await act(async () => {
      root.render(
        <SocialLoginButtons
          providers={selectEnabledProviders('google,github')}
          onContinue={vi.fn()}
          email={{ ...email, lastUsed: true }}
        />
      )
    })
    expect(row()).toEqual([])
    expect(emailBar()!.getAttribute('href')).toBe('/login/email')
    expect(emailBar()!.textContent).toBe('Last usedContinue with email')
    expect([...container.querySelectorAll('div')].some((node) => node.textContent === 'or')).toBe(false)
  })
})

describe('SocialLoginButtons icons', () => {
  const named = () => [...container.querySelectorAll('button')].map((b) => [b.getAttribute('aria-label'), b.title])

  it('renders one icon per provider, Lark and Feishu sharing one, with names and tooltips', async () => {
    const onContinue = vi.fn()
    await act(async () => {
      root.render(
        <SocialLoginButtons
          providers={selectEnabledProviders('google,github,lark,feishu')}
          onContinue={onContinue}
          variant="icons"
          lastUsed="feishu"
        />
      )
    })
    expect(named()).toEqual([
      ['Continue with Google', 'Continue with Google'],
      ['Continue with GitHub', 'Continue with GitHub'],
      ['Continue with Lark / Feishu', 'Continue with Lark / Feishu']
    ])
    const pair = container.querySelector<HTMLButtonElement>('button[aria-label="Continue with Lark / Feishu"]')!
    expect(pair.textContent).toBe('Last used')
    await act(async () => pair.click())
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Continue with Feishu"]')!.click()
    )
    expect(onContinue).toHaveBeenCalledWith('feishu')
  })
})
