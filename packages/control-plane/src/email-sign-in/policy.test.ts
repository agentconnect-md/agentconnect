/** Which addresses a sign-in link may go to is decided on the address alone. */
import { describe, expect, it } from 'vitest'
import { checkEmailSignInAddress, DEFAULT_EMAIL_SIGN_IN_DOMAINS } from './policy.js'

const ALLOWED = new Set(['example.test', 'mail.example.test'])
const check = (raw: string) => checkEmailSignInAddress(raw, ALLOWED)

describe('checkEmailSignInAddress', () => {
  it('accepts an address on an allowed domain, lower-cased and trimmed', () => {
    expect(check('  Some.One@Example.TEST ')).toEqual({
      ok: true,
      email: 'some.one@example.test',
      domain: 'example.test'
    })
    expect(check('a_b-c@mail.example.test')).toMatchObject({ ok: true, domain: 'mail.example.test' })
  })

  it('refuses a domain that is not on the list, a subdomain included', () => {
    expect(check('someone@elsewhere.example.test')).toEqual({ ok: false, reason: 'domain' })
    expect(check('someone@other.test')).toEqual({ ok: false, reason: 'domain' })
  })

  it('refuses a subaddress before anything else', () => {
    expect(check('someone+tag@example.test')).toEqual({ ok: false, reason: 'subaddress' })
    expect(check('someone+tag@other.test')).toEqual({ ok: false, reason: 'subaddress' })
  })

  it('refuses what is not one plain address', () => {
    for (const raw of [
      '',
      'example.test',
      'someone@',
      '@example.test',
      'a@b@example.test',
      'some one@example.test',
      'someone@example',
      '"quoted"@example.test',
      'someone@example.test\nbcc: other@example.test',
      `${'a'.repeat(65)}@example.test`,
      '.someone@example.test',
      'someone.@example.test',
      'some..one@example.test',
      // The Kelvin sign lower-cases to the letter it resembles.
      '\u212Aelvin@example.test',
      `someone@${'a'.repeat(250)}.test`
    ]) {
      expect(check(raw), raw).toEqual({ ok: false, reason: 'invalid' })
    }
  })

  it('ships a starting list of lower-case domains without duplicates', () => {
    expect(new Set(DEFAULT_EMAIL_SIGN_IN_DOMAINS).size).toBe(DEFAULT_EMAIL_SIGN_IN_DOMAINS.length)
    for (const domain of DEFAULT_EMAIL_SIGN_IN_DOMAINS) {
      expect(checkEmailSignInAddress(`someone@${domain}`, new Set(DEFAULT_EMAIL_SIGN_IN_DOMAINS)).ok, domain).toBe(true)
    }
  })
})
