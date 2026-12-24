import { describe, expect, it } from 'vitest'
import { ACCESS_TOKEN_CLAIMS_SCRIPT, SIGN_IN_LINK_CLAIM, SSO_CONNECTOR_CLAIM } from './token-claims.js'

type Claims = Record<string, unknown>
// The identity service runs the script as a module that defines `getCustomJwtClaims`.
const run = new Function(`${ACCESS_TOKEN_CLAIMS_SCRIPT}; return getCustomJwtClaims`)() as (input: {
  context: unknown
}) => Promise<Claims>

const user = { id: 'u1', roles: [], primaryEmail: 'Member@Example.test', ssoIdentities: [] }
const link = (value: string, verified = true) => ({
  type: 'OneTimeToken',
  verified,
  identifier: { type: 'email', value }
})
const claims = (verificationRecords: unknown[], over: object = {}) =>
  run({ context: { user: { ...user, ...over }, interaction: { userId: 'u1', verificationRecords } } })

describe('the access-token claims script', () => {
  it('names the address of a redeemed sign-in link while it is the account’s own', async () => {
    expect((await claims([link('member@example.test')]))[SIGN_IN_LINK_CLAIM]).toBe('member@example.test')
    expect((await claims([link('MEMBER@example.test')]))[SIGN_IN_LINK_CLAIM]).toBe('member@example.test')
  })

  it('names none for another address, an unverified link, another sign-in method, or another account’s sign-in', async () => {
    for (const records of [
      [link('other@example.test')],
      [link('member@example.test', false)],
      [{ type: 'Social', connectorId: 'github' }],
      [{ type: 'EnterpriseSso', connectorId: 'c1', issuer: 'i', enterpriseSsoUserInfo: { id: 's' } }],
      []
    ]) {
      expect(SIGN_IN_LINK_CLAIM in (await claims(records))).toBe(false)
    }
    expect(SIGN_IN_LINK_CLAIM in (await claims([link('member@example.test')], { primaryEmail: null }))).toBe(false)
    const someoneElse = await run({
      context: { user, interaction: { userId: 'u2', verificationRecords: [link('member@example.test')] } }
    })
    expect(SIGN_IN_LINK_CLAIM in someoneElse).toBe(false)
    expect(SIGN_IN_LINK_CLAIM in (await run({ context: { user } }))).toBe(false)
  })

  it('still names the SSO connector of a linked identity, and the roles', async () => {
    const sso = { type: 'EnterpriseSso', connectorId: 'c1', issuer: 'i', enterpriseSsoUserInfo: { id: 's' } }
    const out = await claims([sso], {
      roles: [{ name: 'ADMIN' }],
      ssoIdentities: [{ issuer: 'i', identityId: 's' }]
    })
    expect(out[SSO_CONNECTOR_CLAIM]).toBe('c1')
    expect(out.roles).toEqual(['ADMIN'])
    expect(SIGN_IN_LINK_CLAIM in out).toBe(false)
  })
})
