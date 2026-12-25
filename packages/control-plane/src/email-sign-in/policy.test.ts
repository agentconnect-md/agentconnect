/** Which addresses a sign-in link may go to is decided on the address alone. */
import { describe, expect, it } from 'vitest'
import {
  acceptsSignInAddress,
  checkEmailSignInAddress,
  DEFAULT_EMAIL_SIGN_IN_DOMAINS,
  isHostedMail,
  parseEmailSignInAddress
} from './policy.js'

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

  it('reads the shape of an address whatever its domain', () => {
    expect(parseEmailSignInAddress(' Someone@Other.TEST ')).toEqual({
      ok: true,
      email: 'someone@other.test',
      domain: 'other.test'
    })
    expect(parseEmailSignInAddress('someone+tag@other.test')).toEqual({ ok: false, reason: 'subaddress' })
    expect(parseEmailSignInAddress('someone@other')).toEqual({ ok: false, reason: 'invalid' })
  })

  it('holds the sign-in gate to the list, and to the shape alone where hosted mail is allowed', () => {
    expect(acceptsSignInAddress('someone@example.test', ALLOWED, false)).toBe(true)
    expect(acceptsSignInAddress('someone@other.test', ALLOWED, false)).toBe(false)
    expect(acceptsSignInAddress('someone@other.test', ALLOWED, true)).toBe(true)
    expect(acceptsSignInAddress('someone+tag@other.test', ALLOWED, true)).toBe(false)
    expect(acceptsSignInAddress('someone@other', ALLOWED, true)).toBe(false)
    // A domain the deployment's connector signs in is no link sign-in, whatever the identity service let through.
    const sso = new Set(['sso.example.test'])
    expect(acceptsSignInAddress('Someone@SSO.example.test', ALLOWED, true, sso)).toBe(false)
    expect(acceptsSignInAddress('someone@other.test', ALLOWED, true, sso)).toBe(true)
  })

  it('takes a domain for hosted mail only when every exchanger is a listed service’s', () => {
    for (const exchangers of [
      ['smtp.google.com'],
      ['ASPMX.L.GOOGLE.COM.', 'alt1.aspmx.l.google.com', 'aspmx2.googlemail.com'],
      ['example-test.mail.protection.outlook.com'],
      ['example-test.a-v1.mx.microsoft'],
      ['example-test.mail.protection.partner.outlook.cn'],
      ['mx1.qiye.aliyun.com', 'mx2.qiye.aliyun.com', 'mx3.qiye.aliyun.com'],
      ['mxn.mxhichina.com', 'mxw.mxhichina.com'],
      ['mxbiz1.qq.com', 'mxbiz2.qq.com'],
      ['mxhz.qiye.163.com', 'qiye163mx01.mxmail.netease.com'],
      ['mx1.feishu.cn', 'mx2.feishu.cn', 'mx3.feishu.cn'],
      ['mx1.larksuite.com', 'mx-sg.larksuite.com', 'm1.larksuite.com', 'mx.larksuite.com']
    ]) {
      expect(isHostedMail(exchangers), exchangers.join(' ')).toBe(true)
    }
    for (const exchangers of [
      [],
      // A null MX record: the domain receives no mail.
      [''],
      ['mail.example.test'],
      ['aspmx.l.google.com', 'mail.example.test'],
      // The providers' own consumer mailboxes and look-alike names are not business mail.
      ['gmail-smtp-in.l.google.com'],
      ['mx1.qq.com'],
      ['mxdomain.qq.com'],
      ['smtp.google.com.example.test'],
      ['example.test.mail.protection.outlook.com.example.test'],
      ['xmx1.feishu.cn'],
      // A service's other hosts receive no mail for its customers.
      ['meet.larksuite.com'],
      ['m.larksuite.com'],
      ['mx-anything.larksuite.com']
    ]) {
      expect(isHostedMail(exchangers), exchangers.join(' ')).toBe(false)
    }
  })

  it('ships a starting list of lower-case domains without duplicates', () => {
    expect(new Set(DEFAULT_EMAIL_SIGN_IN_DOMAINS).size).toBe(DEFAULT_EMAIL_SIGN_IN_DOMAINS.length)
    for (const domain of DEFAULT_EMAIL_SIGN_IN_DOMAINS) {
      expect(checkEmailSignInAddress(`someone@${domain}`, new Set(DEFAULT_EMAIL_SIGN_IN_DOMAINS)).ok, domain).toBe(true)
    }
  })
})
