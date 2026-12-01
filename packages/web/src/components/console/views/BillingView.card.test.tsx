// @vitest-environment happy-dom
/**
 * The saved card on the Billing page, pinned where a wrong render misleads:
 *
 * 1. A return from the hosted card page is CHECKED, and a card that earned no credit says why.
 * 2. A failed Remove leaves the card showing — the service changed nothing.
 * 3. Members see what is on file and nothing to press; a service that predates cards shows no card at all.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const CARD = { brand: 'visa', last4: '4242', expMonth: 8, expYear: 2028 }
const mocks = vi.hoisted(() => ({
  role: 'owner',
  search: '',
  account: {} as Record<string, unknown>,
  fetchCardSetup: vi.fn<() => Promise<unknown>>(),
  removeCard: vi.fn<() => Promise<void>>()
}))

vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({
    activeOrg: { id: 'org-1', name: 'acme', slug: 'acme' },
    myRole: mocks.role,
    orgPath: (p: string) => p,
    loading: false
  })
}))
vi.mock('next/navigation', () => ({
  usePathname: () => '/acme/billing',
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search)
}))
vi.mock('@/lib/billing-api', async () => {
  const real = await vi.importActual<typeof import('@/lib/billing-api')>('@/lib/billing-api')
  return {
    ...real,
    fetchBillingAccount: async () => mocks.account,
    fetchBillingTransactions: async () => ({ items: [], nextCursor: null }),
    fetchBillingCardSetup: mocks.fetchCardSetup,
    removeBillingCard: mocks.removeCard
  }
})

const BillingView = (await import('./BillingView')).default

let host: HTMLElement
let root: Root

async function render() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <BillingView />
      </SWRConfig>
    )
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

const button = (label: string) =>
  Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)

beforeEach(() => {
  vi.useFakeTimers()
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = { FEATURE_FLAGS: 'billing' }
  mocks.role = 'owner'
  mocks.search = ''
  mocks.account = { orgId: 'org-1', balanceMicro: 0, state: 'suspended', card: null, cardPromoAvailable: true }
  mocks.fetchCardSetup.mockReset()
  mocks.removeCard.mockReset()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = {}
})

describe('payment method card', () => {
  it('offers free credit only while the service says the org can still get it', async () => {
    await render()
    expect(host.innerHTML).toContain('Add a card to get free credit')

    await act(async () => root.unmount())
    host.remove()
    mocks.account = { ...mocks.account, cardPromoAvailable: false }
    await render()
    expect(host.innerHTML).toContain('No card on file')
    expect(host.innerHTML).not.toContain('free credit')
  })

  it('shows nothing about cards against a service that predates them', async () => {
    mocks.account = { orgId: 'org-1', balanceMicro: 0, state: 'suspended' }
    await render()
    expect(host.innerHTML).not.toContain('Payment method')
  })

  it('keeps the card on screen and says so when Remove fails', async () => {
    mocks.account = { ...mocks.account, card: CARD, cardPromoAvailable: false }
    mocks.removeCard.mockRejectedValue(new Error('bad gateway'))
    await render()
    expect(host.innerHTML).toContain('Visa ending in 4242')
    await act(async () => button('Remove')!.click())
    expect(mocks.removeCard).toHaveBeenCalledTimes(1)
    expect(host.innerHTML).toContain('still on file')
    expect(host.innerHTML).toContain('Visa ending in 4242')
  })

  it('keeps the card of a plan that will renew: Remove is off and says why, Replace stays', async () => {
    mocks.account = {
      ...mocks.account,
      card: CARD,
      cardPromoAvailable: false,
      cardUsedByPlan: true,
      cardRemovable: false
    }
    await render()
    expect(button('Remove')!.disabled).toBe(true)
    expect(button('Replace')!.disabled).toBe(false)
    expect(host.querySelector('[data-card-plan-note]')?.textContent).toContain('Your plan renews on this card')
  })

  it('never promises no charge for a card the plan charges, on the card or in the Replace dialog', async () => {
    mocks.account = {
      ...mocks.account,
      card: CARD,
      cardPromoAvailable: false,
      cardUsedByPlan: true,
      cardRemovable: false
    }
    await render()
    expect(host.innerHTML).toContain('Your plan is charged to this card')
    expect(host.innerHTML).not.toContain('Never charged on its own')
    await act(async () => button('Replace')!.click())
    expect(host.innerHTML).toContain('A renewal that is still unpaid is charged to it right away')
    expect(host.innerHTML).not.toContain("You won't be charged")
  })

  it('reads a refused removal as the plan keeping its card, not as a failure to retry', async () => {
    mocks.account = { ...mocks.account, card: CARD, cardPromoAvailable: false }
    const { BillingError } = await import('@/lib/billing-api')
    mocks.removeCard.mockRejectedValue(new BillingError('this card pays for the plan', 409))
    await render()
    await act(async () => button('Remove')!.click())
    expect(host.innerHTML).not.toContain('still on file')
    expect(host.querySelector('[data-card-plan-note]')?.textContent).toContain('Your plan renews on this card')
    expect(button('Remove')!.disabled).toBe(true)
  })

  it('asks before removing the card of a plan set to end, and removes nothing on a no', async () => {
    mocks.account = {
      ...mocks.account,
      card: CARD,
      cardPromoAvailable: false,
      cardUsedByPlan: true,
      cardRemovable: true
    }
    mocks.removeCard.mockResolvedValue()
    // The console's own dialog, never the browser's: a native confirm here would throw.
    window.confirm = () => {
      throw new Error('native confirm')
    }
    const inDialog = (label: string) =>
      Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => b.textContent?.trim() === label) as
        HTMLButtonElement | undefined
    await render()
    expect(host.querySelector('[data-card-plan-note]')).toBeNull()
    await act(async () => button('Remove')!.click())
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Remove this card?')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'add a card again before you can keep the plan'
    )
    await act(async () => inDialog('Cancel')!.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(mocks.removeCard).not.toHaveBeenCalled()
    await act(async () => button('Remove')!.click())
    await act(async () => inDialog('Remove')!.click())
    expect(mocks.removeCard).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    Reflect.deleteProperty(window, 'confirm')
  })

  it('removes a card no plan uses at once, with nothing to confirm', async () => {
    mocks.account = { ...mocks.account, card: CARD, cardPromoAvailable: false }
    mocks.removeCard.mockResolvedValue()
    await render()
    await act(async () => button('Remove')!.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(mocks.removeCard).toHaveBeenCalledTimes(1)
  })

  it('lets a later account read unlock a card a refusal had locked', async () => {
    mocks.account = { ...mocks.account, card: CARD, cardPromoAvailable: false }
    const { BillingError } = await import('@/lib/billing-api')
    mocks.removeCard.mockRejectedValue(new BillingError('this card pays for the plan', 409))
    await render()
    // The owner cancelled the plan meanwhile: the reread after the refusal says the card may go.
    mocks.account = { ...mocks.account, cardUsedByPlan: true, cardRemovable: true }
    await act(async () => button('Remove')!.click())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(button('Remove')!.disabled).toBe(false)
    expect(host.querySelector('[data-card-plan-note]')).toBeNull()
  })

  it('gives a member the card and nothing to press', async () => {
    mocks.role = 'member'
    mocks.account = { ...mocks.account, card: CARD, cardPromoAvailable: false }
    await render()
    expect(host.innerHTML).toContain('Visa ending in 4242')
    expect(host.innerHTML).toContain('Only owners can change the card')
    expect(button('Replace')).toBeUndefined()
    expect(button('Remove')).toBeUndefined()
  })
})

describe('card return', () => {
  it('checks the setup instead of trusting the redirect, then explains a card that already claimed the credit', async () => {
    mocks.search = 'cardSetup=success&setup=cs_1'
    mocks.fetchCardSetup
      .mockResolvedValueOnce({ id: 'cs_1', status: 'pending', promoOutcome: null, card: null })
      .mockResolvedValue({ id: 'cs_1', status: 'completed', promoOutcome: 'card_used', card: CARD })
    await render()
    expect(host.innerHTML).toContain('Checking your card')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500)
    })
    expect(host.innerHTML).toContain('Card saved')
    expect(host.innerHTML).toContain('This card has already claimed the free credit')
    // No credit and none earned: paying for some is the other way forward.
    expect(button('Add credits')).toBeDefined()
  })

  it('reads a cancel as not saved without asking the service', async () => {
    mocks.search = 'cardSetup=cancel&setup=cs_1'
    await render()
    expect(host.innerHTML).toContain("Card wasn't saved")
    expect(mocks.fetchCardSetup).not.toHaveBeenCalled()
  })
})
