import { describe, expect, it, vi } from 'vitest'
import { signInAddressFor, type AccountAddressDeps } from './account-address.js'

const ASKED = 'second@example.test'

function deps(over: Partial<AccountAddressDeps> = {}): AccountAddressDeps {
  return {
    holdsPrimaryEmail: vi.fn(async () => false),
    subjectsWithLinkedEmail: vi.fn(async () => ['sub-1']),
    accountNow: vi.fn(async () => ({ primaryEmail: 'first@example.test', verified: [ASKED] })),
    ...over
  }
}

describe('signInAddressFor', () => {
  it('leads an address one account holds through a verified sign-in method to that account’s own address', async () => {
    expect(await signInAddressFor(deps(), ASKED)).toBe('first@example.test')
  })

  it('keeps the asked address when it is some account’s own, whatever else carries it', async () => {
    const d = deps({ holdsPrimaryEmail: vi.fn(async () => true) })
    expect(await signInAddressFor(d, ASKED)).toBe(ASKED)
    expect(d.subjectsWithLinkedEmail).not.toHaveBeenCalled()
  })

  it('keeps the asked address when no account, or more than one, carries it', async () => {
    expect(await signInAddressFor(deps({ subjectsWithLinkedEmail: async () => [] }), ASKED)).toBe(ASKED)
    const several = deps({ subjectsWithLinkedEmail: async () => ['sub-1', 'sub-2'] })
    expect(await signInAddressFor(several, ASKED)).toBe(ASKED)
    expect(several.accountNow).not.toHaveBeenCalled()
  })

  it('keeps the asked address when the identity service no longer has a verified method with it', async () => {
    // The record still names the address: the method was unlinked, or is one whose address a tenant sets.
    const unlinked = deps({
      accountNow: async () => ({ primaryEmail: 'first@example.test', verified: ['other@example.test'] })
    })
    expect(await signInAddressFor(unlinked, ASKED)).toBe(ASKED)
    // Nor when the account itself is gone.
    expect(await signInAddressFor(deps({ accountNow: async () => null }), ASKED)).toBe(ASKED)
  })

  it('keeps the asked address for an account that has no address of its own', async () => {
    const bare = deps({ accountNow: async () => ({ primaryEmail: null, verified: [ASKED] }) })
    expect(await signInAddressFor(bare, ASKED)).toBe(ASKED)
  })
})
