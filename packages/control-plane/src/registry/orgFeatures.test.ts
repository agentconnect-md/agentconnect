import { describe, expect, it, vi } from 'vitest'
import type { BotRecord } from '../persistence/ports.js'
import { orgFeatures, settleOrgFeatures, settleOrgSso, type OrgFeatureSettleDeps } from './orgFeatures.js'

const listed = (features: readonly string[] | null) => orgFeatures({ features: async () => features })

function deps(features: readonly string[] | null, memberSource: 'invite' | 'domain' = 'domain', idpDown = false) {
  const calls: unknown[][] = []
  const settle: OrgFeatureSettleDeps = {
    features: listed(features),
    bots: {
      listForOrg: async () =>
        [
          { id: 'bot-http', transport: 'http' },
          { id: 'bot-socket', transport: 'socket' }
        ] as BotRecord[]
    },
    syncBot: vi.fn(async (botId: string) => void calls.push(['syncBot', botId])),
    ssoDomains: {
      memberSource: async () => memberSource,
      setMemberSource: vi.fn(async (...args: unknown[]) => void calls.push(['setMemberSource', ...args])) as never
    },
    ssoConnections: {
      withdraw: vi.fn(async (orgId: string) => {
        if (idpDown) throw new Error('identity service unreachable')
        calls.push(['withdraw', orgId])
      })
    }
  }
  return { settle, calls }
}

describe('organization features', () => {
  it('leaves every feature available without a policy list, and otherwise only the listed ones', async () => {
    expect(await orgFeatures().has('org-1', 'email')).toBe(true)
    expect(await listed(null).has('org-1', 'organizationSso')).toBe(true)
    expect(await listed([]).has('org-1', 'email')).toBe(false)
    expect(await listed(['email']).has('org-1', 'email')).toBe(true)
    expect(await listed(['email']).has('org-1', 'organizationSso')).toBe(false)
  })

  it('stops domain joins, then withdraws the connection, when the plan drops single sign-on', async () => {
    const { settle, calls } = deps(['email'])
    await settleOrgSso(settle, 'org-1')
    expect(calls).toEqual([
      ['setMemberSource', 'org-1', 'invite', null],
      ['withdraw', 'org-1']
    ])
  })

  it('stops domain joins even when the identity service refuses the withdrawal, which the next pass retries', async () => {
    const { settle, calls } = deps(['email'], 'domain', true)
    await expect(settleOrgSso(settle, 'org-1')).rejects.toThrow('identity service unreachable')
    expect(calls).toEqual([['setMemberSource', 'org-1', 'invite', null]])
  })

  it('leaves single sign-on alone while the plan includes it, and an invite-only org’s member source alone', async () => {
    const kept = deps(['organizationSso'])
    await settleOrgSso(kept.settle, 'org-1')
    expect(kept.calls).toEqual([])
    const invite = deps([], 'invite')
    await settleOrgSso(invite.settle, 'org-1')
    expect(invite.calls).toEqual([['withdraw', 'org-1']])
  })

  it('re-syncs the organization’s HTTP bots after settling, so their platforms re-read the plan', async () => {
    const { settle, calls } = deps(['organizationSso'])
    await settleOrgFeatures(settle, 'org-1')
    expect(calls).toEqual([['syncBot', 'bot-http']])
  })

  it('re-syncs the bots even when the SSO withdrawal fails, then reports the failure', async () => {
    const { settle, calls } = deps([], 'invite', true)
    await expect(settleOrgFeatures(settle, 'org-1')).rejects.toThrow('identity service unreachable')
    expect(calls).toEqual([['syncBot', 'bot-http']])
  })
})
